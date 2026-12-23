# Single Global Feishu Bot Gateway, Multi-Group Routing & In-Thread Card UX

## Purpose & Scope

Owns the single global Feishu `WSClient` long connection (`~/.specovo/feishu.jsonc` + `~/.specovo/.env`), 1:1 Feishu-Group-to-Target-Repository routing (`chatId`), initial `/claim <token>` Global Admin DM pairing (the ONLY literal slash command in Feishu), natural-language-only Bot DM conversation & Global/Project Config & Dashboard Card dispatch, natural-language `globalAdmins`-authorized zero-path new-project binding in unbound groups, natural-language bound-group entry routing (conversational Q&A, Project Config Card / Project Workflows Dashboard Card dispatch without creating stray worktrees, and lazy workflow thread launch), live 1:1 Feishu group role synchronization (`Maintainer` vs. `Member`), unified bot-mention sub-thread lifecycle, CardKit JSON 2.0 streaming reply cards with conclusion-first folding, CardKit 2.0 wire-format `element_id` enforcement, and the single in-place live execution progress card inside project threads.

## Concepts & State

- **Single Global Bot, Per-Group Project Isolation**: One SpecOvO daemon runs **one** Feishu `WSClient` and OpenAPI `Client` authenticated with the global Feishu Bot (`feishu.jsonc` `appId` + `.env` / env `FEISHU_APP_SECRET`), dispatching incoming group messages, role events, and `card.action.trigger` callbacks strictly to the matching project by `chatId` / card action payload (zero Bitable event subscriptions).
- **Native Group Role Mapping**:
  - `Maintainer` = Feishu Group Owner (`owner_id`) + Group Admins (`chat_managers`).
  - `Member` = All other human members of the bound Feishu group.
- **Thread Card Types**:
  1. *Streaming Reply Card*: CardKit 2.0 `streaming_mode: true` Markdown card used uniformly for live `Orchestrator` dialogue across Bot DM, unbound groups, and bound project groups.
  2. *In-Place Execution Progress Card*: Single persistent CardKit 2.0 card per workflow thread refreshed in-place across waiting, coding, reviewing, blocked, and merged states.

## Requirements & Scenarios

### Single Global Feishu Bot Routing Across Per-Project Groups & Live Role Sync

SpecOvO MUST connect **one** global Feishu Bot via `@larksuiteoapi/node-sdk` `WSClient` using `~/.specovo/feishu.jsonc` (`appId`, `domain`, optional `feishuDomain`) and `FEISHU_APP_SECRET` (from `process.env` or `~/.specovo/.env`), probe `/open-apis/bot/v3/info` for the Bot's `open_id` and real display name (`app_name`) so runtime Feishu replies render `@<actual-bot-name>` (falling back to `@<bot-name>` when unavailable, while offline CLI hints and docs use `@<bot-name>` rather than hardcoding `@Bot`), route group messages, card actions, and role events 1:1 to configured projects by `project.jsonc` `chatId` (enforcing uniqueness of `chatId` and non-overlapping `repoPath` across projects), and sync each bound group's `Maintainer`s (`owner_id` union `chat_managers`) and `Member`s into `projects/<project>/project.jsonc` (without touching `projects/<project>/config.jsonc` and without requiring Bitable permissions or `drive.file.bitable_record_changed_v1` event subscriptions).

- **Scenario: Single global Bot routes concurrent turns across two isolated project groups**
  - **WHEN** the global Bot is in group `oc_alpha` (`projects/alpha/project.jsonc`) and group `oc_beta` (`projects/beta/project.jsonc`) and users mention the bot in both groups simultaneously
  - **THEN** the single `WSClient` routes each turn strictly to its bound project's `Orchestrator`, `Spec Repo`, and `bwrap` workspace with per-group `Maintainer`/`Member` authority isolated by `chatId`.
- **Scenario: Group admin promotion immediately grants `Maintainer` authority on CardKit panels and approvals**
  - **WHEN** the Feishu Group Owner promotes user `ou_123` to Group Admin (`chat_managers`)
  - **THEN** SpecOvO updates `project.jsonc` `maintainers` upon the Feishu chat event and immediately authorizes `ou_123` on the Project Config Card, Project Workflows Dashboard Card, and Gate-1/Gate-2 approvals.

### Unified Natural-Language Bot Interaction (Zero Rigid Commands Beyond `/claim`), Private `specovo-bot` Control Plane, Unified CardKit 2.0 Streaming Replies & Persistent DM Sessions

All operations in bound project groups MUST enter via bot-mention sub-threads (`thread_id`), opening a dedicated sub-thread on main-group mentions, routing subsequent in-thread replies automatically without re-mentioning, and ignoring unmentioned main-group chatter without opening sessions or writing local `chat-log/*.jsonl` files. Outside the one-time host pairing token (`/claim <token>`), SpecOvO MUST NOT require users to memorize rigid slash commands or CLI-like flags (`/config`, `bind`, `config`, `board`) inside Feishu chat, and MUST NOT expose server filesystem paths (`~/.specovo/...`, `config.jsonc`, `feishu.jsonc`, `.env`, `/home/...`) in Feishu cards, toasts, or replies. Every other interaction — in Bot DM, unbound groups, and bound project groups — MUST run through a single unified `Orchestrator` powered by `workflow.orchestrator` (`pi-durable`), delivering replies uniformly via CardKit JSON 2.0 Markdown streaming reply cards (`StreamingReplyCardSession`), reading the `feishu-control` Markdown skill, and invoking an internal-only `specovo-bot` CLI (never exposed in the user-facing `specovo` CLI or `package.json` `bin`, never mounted or tokenized for `Subagent`/`Coder`/`Reviewer`, supporting `--help`) over a `0600` local Unix socket authenticated with a host-signed per-turn HMAC token (`SPECOVO_BOT_TOKEN` locking `scope`, `senderId`, `chatId`, `threadId`, `rootMessageId`, and `projectId`):

- **Private Internal `specovo-bot` Subcommands (4 Flat Orthogonal Commands, Minimal Flags `--project`/`--workflow`/`--repo`/`--base`, Deterministic Host RBAC)**:
  1. `specovo-bot status [--project <project>] [--workflow <slug>]`: Read-only non-secret overview including active workflows (with `reviewDocUrl`, `stage`, `riskTier`, `codeBaseRef`/`codeTargetBranch`, active overrides, and `updatedAt`), current repo branch/HEAD info, plus recent completed history, or full single-workflow detail when `--workflow <slug>` is specified. In a bound group, `--project` is omitted (auto-scoped to the current group's project; cross-project queries rejected). In DM, omitting `--project` returns global defaults (for `Global Admin`s) plus all projects where `senderId` is a `Maintainer` or `Member`; passing `--project <project>` scopes to that accessible project (and is required when passing `--workflow <slug>` from DM). Zero host paths or secrets are returned.
  2. `specovo-bot card <config | dashboard | approval> [--project <project>] [--workflow <slug>]`: Sends interactive Feishu CardKit 2.0 cards inline (never mutating config or approving gates directly):
     - `card config [--project <project>]`: In a bound group, sends the current group's **Project Config Card**. In DM, omitting `--project` sends the **Global Config Card** (`globalAdmins`-only); passing `--project <project>` sends that project's **Project Config Card** to DM (for accessible members; edits remain strictly `Maintainer`-gated).
     - `card dashboard [--project <project>]`: In a bound group, sends the current group's **Project Workflows Dashboard Card**. In DM, requires `--project <project>` and sends that accessible project's Dashboard Card to DM.
     - `card approval --workflow <slug> [--project <project>]`: `Maintainer`-only (`isVerifiedMaintainer`); dispatches the full 3-tier anti-rubber-stamp DM approval card to `senderId` (requires `--project <project>` when invoked from DM).
  3. `specovo-bot init <project> [--repo <git-url>]`: Unbound group ONLY + `globalAdmins` ONLY (NO `--branch` flag); `<project>` is the repository folder name and canonical project name (`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`). Rejects host filesystem paths (`/...`, `~/...`, `file://...`, `..`), runs pure `git init` when `--repo` is omitted or pure `git clone <git-url>` when `--repo <git-url>` is provided strictly inside host `reposDir` without silently checking out or creating branches, writes `projects/<project>/project.jsonc` (`name`, `repoPath`, `chatId`, roles, `initialized: false`) and initial `projects/<project>/MEMORY.md`, syncs roles, pins the initial Dashboard Card, cleanly finishes the current streaming card, and hands off sequentially into Day-0 onboarding (`spec-grill` / `spec-bootstrap`).
  4. `specovo-bot start <workflow-slug> [--base <ref>]`: Bound group ONLY (when the thread has no active workflow yet); `<workflow-slug>` is **required** and MUST be a valid semantic ASCII `kebab-case` identifier (`^[a-z0-9][a-z0-9-]{1,47}$`), with at most **1 optional flag `--base <ref>`** accepting any valid Git ref (branch, tag, or commit SHA; omitted defaults to the project repo's current `HEAD`). Lazily creates `state/<slug>.jsonc` (`WorkflowState` with `codeBaseRef`/`codeBaseSha`/`codeTargetBranch`) and isolated `Spec worktree` and promotes the running thread in-place into `spec-grill` — so greetings, read-only Q&A, memory updates, repo Git inspection, and card requests create ZERO stray workflow states or Git worktrees.

- **Persistent Per-User DM `pi-durable` Sessions & Unified Streaming Card Replies**:
  - Each DM user gets **1 persistent `pi-durable` JSONL session** under `SPECOVO_HOME/state/dm/<base64url(senderId)>/main.jsonl` using `workflow.orchestrator`'s configured compaction/retry/stream settings (surviving restarts and hibernating cleanly when idle, with no artificial hardcoded message count cap and no `chat clear` command that would desync from Feishu's visible DM history).
  - DM turns and unbound-group `globalAdmin` turns deliver replies through the same CardKit JSON 2.0 `StreamingReplyCardSession` used in bound project groups (auto-collapsing tool steps and rendering Markdown replies inline), while non-`globalAdmin` mentions in unbound groups are rejected immediately without exposing `init`.

- **Scenario: Natural-language Bot DM greeting, membership-scoped status, and Global/Project Config Cards**
  - **WHEN** a `globalAdmin` sends `"hi"` in Bot DM, asks about project/workflow status, and later asks `"帮我改一下全局模型配置"` (or a project member asks for a specific project's dashboard/config card)
  - **THEN** SpecOvO replies via CardKit 2.0 Markdown streaming cards in a persistent per-user `pi-durable` session (surviving restarts, zero slash-command hints, zero host paths), answers status strictly scoped to projects the sender belongs to via `specovo-bot status [--project <project>] [--workflow <slug>]`, and runs `specovo-bot card config [--project <project>]` / `specovo-bot card dashboard --project <project>` to deliver interactive cards inline in DM.
- **Scenario: Natural-language unbound-group initialization via `specovo-bot init`**
  - **WHEN** a `globalAdmin` mentions `@SpecOvO` in an unbound group saying `"帮我新建一个叫 demo-sandbox 的项目"` (or pastes a remote Git URL)
  - **THEN** `Orchestrator` invokes `specovo-bot init demo-sandbox` (or `specovo-bot init <project> --repo <git-url>`) over the signed turn socket; host TypeScript enforces `globalAdmins` and zero-path `reposDir` isolation, runs `git init` or `git clone`, registers `project.jsonc`, pins the Dashboard Card, finishes the streaming reply card cleanly, and starts Day-0 onboarding.
- **Scenario: Host absolute path or `file://` URL rejected from Feishu chat**
  - **WHEN** a `globalAdmin` attempts to initialize a project pointing to `/etc/secret`, `~/other/repo`, or `file:///etc/passwd`
  - **THEN** `specovo-bot init` rejects the target deterministically without probing that path and instructs the operator to use a project name / remote Git URL under `reposDir` or run `specovo init --repo <path>` locally on the host.
- **Scenario: Natural-language bound-group card/Q&A creates zero worktrees; workflow starts lazily with required semantic `<workflow-slug>`**
  - **WHEN** a user in an initialized bound group posts `@SpecOvO 打开项目配置` or `@SpecOvO 看看进度看板`, and later posts `@SpecOvO 新增 OAuth 登录功能`
  - **THEN** the config and dashboard requests run `specovo-bot card config` / `specovo-bot card dashboard` with ZERO workflow state or Git worktree created, while the feature request runs `specovo-bot start add-oauth-login` (with required semantic `<workflow-slug>`) to lazily provision `state/add-oauth-login.jsonc` and isolated `Spec worktree` in the same turn.

### Initial Global Admin Pairing via One-Time `/claim <token>` DM

When `specovo start` boots with an empty `feishu.jsonc` `globalAdmins` list (`[]`), the daemon SHALL generate an in-memory 128-bit CSPRNG one-time pairing token (`crypto.randomBytes(16).toString("hex")`, 32 lowercase hex characters, no prefix, never persisted to disk) with a 15-minute TTL and a 5-failed-attempt lockout, printing `/claim <token>` to the host startup log. When a user DMs `/claim <token>` to the Bot, SpecOvO MUST compare the `SHA-256` digest in constant time (`crypto.timingSafeEqual`); on match, it SHALL persist the sender's `open_id` to `feishu.jsonc` `globalAdmins`, invalidate the token immediately, reply in DM confirming Global Admin status (telling the user they can chat naturally here or mention `@<actual-bot-name>` in any group to bind a project), and immediately send the interactive **Global Config Card** in DM. Once `globalAdmins` contains at least one entry, `/claim` MUST remain permanently disabled and no pairing token SHALL be generated on subsequent restarts.

- **Scenario: Operator claims first Global Admin via one-time DM token and receives the Global Config Card**
  - **WHEN** `specovo start` runs with `globalAdmins: []` and the host operator DMs `/claim <32-hex-token>` within 15 minutes
  - **THEN** SpecOvO records the sender's `open_id` in `~/.specovo/feishu.jsonc` `globalAdmins`, invalidates the token, sends a confirmation reply plus the interactive Global Config Card in DM, and rejects any subsequent `/claim` attempts.
- **Scenario: Expired or brute-forced claim token fails closed**
  - **WHEN** 5 invalid `/claim` attempts occur or 15 minutes elapse before claiming
  - **THEN** the in-memory pairing token is invalidated immediately and subsequent `/claim` attempts (even with the original token) fail closed without modifying `feishu.jsonc`.

### CardKit 2.0 Wire-Format `element_id` Enforcement

All Feishu CardKit JSON 2.0 cards (`StreamingReplyCard`, `ThreadProgressCard`, `MaintainerApprovalCard`, `GlobalConfigCard`, `ProjectConfigCard`, `ProjectWorkflowsDashboardCard`) MUST enforce Feishu's CardKit v1 wire constraint that every `element_id` matches `^[a-zA-Z][a-zA-Z0-9_]{0,19}$` (maximum 20 characters), validated at runtime by `assertValidCardV2Schema`, with interactive `checker` elements using the identical `element_id` / `name` identifier when synchronizing `form_value` submissions in `ApprovalCardsController`.

### Streaming Reply Cards with Auto-Collapsing Status & Conclusion-First Folding

Short interactive `Orchestrator` turns MUST render as Feishu CardKit JSON 2.0 (`"schema": "2.0"`) streaming cards (`streaming_mode: true`), displaying live tool/thinking status in a compact top element that collapses automatically upon turn completion. Replies MUST follow conclusion-first sentence ordering (answer/decision in sentence 1 of the reply and sentence 1 of every paragraph/list item), folding extended reasoning or long listings inside a native `collapsible_panel` (or deterministic prefix fold) without invoking a secondary summarization LLM.

- **Scenario: Streaming reply finishes and folds verbose detail**
  - **WHEN** `Orchestrator` searches codebase files and answers an interview turn exceeding the compact word threshold
  - **THEN** the card streams live tool status during search, collapses the thinking header once done, keeps the leading conclusion visible on one mobile screen, and places detailed context inside an expandable `collapsible_panel`.

### Single In-Place Live Progress Card, Silent Heartbeat & Action Controls

When a workflow enters approval wait or multi-minute background execution, SpecOvO MUST detach immediately and maintain **1 single CardKit 2.0 progress card** inside the thread (updating in-place over its multi-day CardKit lifecycle without posting repeated chat messages, sending a new notification message only upon Gate completion or blocking error):
- **Compact Layout & Silent Heartbeat**: Keep the primary card body ~3 lines (current stage badge + Cloud Doc link, with granular `tasks.md` checkboxes tucked inside a collapsed `collapsible_panel`) and silently refresh a status heartbeat line roughly every 30 seconds during active CLI runs (showing elapsed duration, current action, or `Reviewer` rework round).
- **Polite Approval Nudge**: While awaiting Gate 1 or Gate 2, display waiting status and expose a cooldown-throttled **`[ Remind Maintainer ]`** button (e.g., max once per 30 minutes) that sends a polite DM reminder to project `Maintainer`s.
- **Authorized `[ Abandon & Close ]`**: Allow only the workflow requester or a `Maintainer` to click **`[ Abandon & Close ]`** (with confirmation dialog, permanently closing the workflow, halting any active `Subagent`/`Herdr` session, and tearing down active worktrees; requirement adjustments happen directly in-thread via `Bot` `steer` without a separate pause button); reject clicks from unrelated `Member`s.
- **Contextual Error Retry**: If semantic rework escalates or an execution error occurs, turn the card red, send 1 alert message, and allow recovery either via **`[ Retry ]`** (`Maintainer`) or by replying in-thread with supplemental guidance text.
- **Clean Completion Archive**: Upon Gate-2 merge, collapse process details into a clean `Merged` summary card with final Cloud Doc links and **no exposed `[ Revert ]` button** in chat.

- **Scenario: Silent heartbeat during long CLI build and unauthorized abandon attempt**
  - **WHEN** `Coder` runs for 4 minutes on workflow `add-export` and an unrelated group member (neither requester nor `Maintainer`) clicks `[ Abandon & Close ]`
  - **THEN** the card updates its elapsed-time heartbeat silently in-place every ~30s without chat notification spam, and the unauthorized click is rejected with an ephemeral permission notice leaving `Coder` running.

## UX & Taste Constraints

- Never stream raw CLI stdout/stderr walls or source-code diffs into Feishu threads.
- Never expose host filesystem paths or internal config filenames in Feishu cards, toasts, or chat replies.
- Keep default card height compact enough to fit within half a mobile phone screen (`schema: "2.0"`).

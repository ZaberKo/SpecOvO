# Per-Project Feishu Bot Bridge, Role Mapping & In-Thread Card UX

## Purpose & Scope

Owns multi-project Feishu `WSClient` long-connection management (`@larksuiteoapi/node-sdk` + `@larksuite/cli`), 1:1 Target-Repository-to-Feishu-Group-and-Bot routing (`Mode B`), live 1:1 Feishu group role mapping (`Maintainer` vs. `Member`), unified `@Bot` sub-thread lifecycle, CardKit JSON 2.0 streaming reply cards with conclusion-first folding, and the single in-place live execution progress card inside project threads.

## Concepts & State

- **1:1 Project Bot Topology (`Mode B`)**: One SpecOvO process runs one dedicated Feishu `WSClient` instance per configured project (`appId` + env `appSecret`), bound 1:1 to that project's dedicated Feishu group (`chatId`) and Target Repository.
- **Native Group Role Mapping**:
  - `Maintainer` = Feishu Group Owner (`owner_id`) + Group Admins (`chat_managers`).
  - `Member` = All other human members of the bound Feishu group.
- **Thread Card Types**:
  1. *Streaming Reply Card*: CardKit 2.0 `streaming_mode: true` card for live `Orchestrator` dialogue.
  2. *In-Place Execution Progress Card*: Single persistent CardKit 2.0 card per task thread refreshed in-place across waiting, coding, reviewing, blocked, and merged states.

## Requirements & Scenarios

### Multi-Repo Dedicated Bot Routing & Live Group Role Sync

SpecOvO MUST connect each configured project's dedicated Feishu Bot via `@larksuiteoapi/node-sdk` `WSClient` (requiring zero public HTTPS endpoint), derive `Maintainer`s (`owner_id` union `chat_managers`) and `Member`s directly from `GET /open-apis/im/v1/chats/:chat_id` + member list APIs on startup, and update `project.jsonc` + Feishu Base permissions automatically upon receiving Feishu chat member/manager/owner change events.

- **Scenario: Group admin promotion immediately grants `Maintainer` authority**
  - **WHEN** the Feishu Group Owner promotes user `ou_123` to Group Admin (`chat_managers`)
  - **THEN** SpecOvO updates `project.jsonc` `maintainers` upon the Feishu chat event, refreshes `Project Control Base` permissions, and accepts `ou_123` on Gate-1/Gate-2 approvals.

### Unified `@Bot` Entry & Sub-Thread Routing

All user operations in a project group MUST enter via `@Bot` (with zero special `/init` slash commands). An `@Bot` message in the main group MUST open a dedicated Feishu sub-thread (`thread_id`) routed to that thread's `Orchestrator` session; subsequent replies inside that `thread_id` MUST route automatically without requiring `@Bot`, while unmentioned messages in the main group MUST be ignored by the router without triggering `Orchestrator` replies or redundant local `chat-log/` writes (prior main-group discussions remain queryable on demand via `lark-cli im`).

- **Scenario: Main-group `@Bot` vs. in-thread follow-up vs. main-group chatter**
  - **WHEN** user A posts `@Bot add CSV export` in the main group, replies `include header timestamps` inside the created thread without `@Bot`, and user B chats casually in the main group without `@Bot`
  - **THEN** the first two messages route to the same `thread_id` `Orchestrator` session while user B's main-group message is ignored without opening a session or writing local chat-log files.

### Streaming Reply Cards with Auto-Collapsing Status & Conclusion-First Folding

Short interactive `Orchestrator` turns MUST render as Feishu CardKit JSON 2.0 (`"schema": "2.0"`) streaming cards (`streaming_mode: true`), displaying live tool/thinking status in a compact top element that collapses automatically upon turn completion. Replies MUST follow conclusion-first sentence ordering (answer/decision in sentence 1 of the reply and sentence 1 of every paragraph/list item), folding extended reasoning or long listings inside a native `collapsible_panel` (or deterministic prefix fold) without invoking a secondary summarization LLM.

- **Scenario: Streaming reply finishes and folds verbose detail**
  - **WHEN** `Orchestrator` searches codebase files and answers an interview turn exceeding the compact word threshold
  - **THEN** the card streams live tool status during search, collapses the thinking header once done, keeps the leading conclusion visible on one mobile screen, and places detailed context inside an expandable `collapsible_panel`.

### Single In-Place Live Progress Card, Silent Heartbeat & Action Controls

When a task enters approval wait or multi-minute background execution, SpecOvO MUST detach immediately and maintain **1 single CardKit 2.0 progress card** inside the thread (updating in-place over its multi-day CardKit lifecycle without posting repeated chat messages, sending a new notification message only upon Gate completion or blocking error):
- **Compact Layout & Silent Heartbeat**: Keep the primary card body ~3 lines (current stage badge + Cloud Doc link, with granular `tasks.md` checkboxes tucked inside a collapsed `collapsible_panel`) and silently refresh a status heartbeat line roughly every 30 seconds during active CLI runs (showing elapsed duration, current action, or `Reviewer` auto-rework round `1/3`).
- **Polite Approval Nudge**: While awaiting Gate 1 or Gate 2, display waiting status and expose a cooldown-throttled **`[ Remind Maintainer ]`** button (e.g., max once per 30 minutes) that sends a polite DM reminder to project `Maintainer`s.
- **Authorized `[ Abandon & Close ]`**: Allow only the task requester or a `Maintainer` to click **`[ Abandon & Close ]`** (with confirmation dialog, permanently closing the task, halting any active `Subagent`/`Herdr` session, and tearing down active worktrees; requirement adjustments happen directly in-thread via `Bot` `steer` without a separate pause button); reject clicks from unrelated `Member`s.
- **Contextual Error Retry**: If bounded auto-rework exhausts or an execution error occurs, turn the card red, send 1 alert message, and allow recovery either via **`[ Retry ]`** (`Maintainer`) or by replying in-thread with supplemental guidance text.
- **Clean Completion Archive**: Upon Gate-2 merge, collapse process details into a clean `Merged` summary card with final Cloud Doc links and **no exposed `[ Revert ]` button** in chat (keeping one-click `git revert` exclusively inside `Project Control Base`).

- **Scenario: Silent heartbeat during long CLI build and unauthorized abandon attempt**
  - **WHEN** `Coder` runs for 4 minutes on task `add-export` and an unrelated group member (neither requester nor `Maintainer`) clicks `[ Abandon & Close ]`
  - **THEN** the card updates its elapsed-time heartbeat silently in-place every ~30s without chat notification spam, and the unauthorized click is rejected with an ephemeral permission notice leaving `Coder` running.

## UX & Taste Constraints

- Never stream raw CLI stdout/stderr walls or source-code diffs into Feishu threads.
- Keep default card height compact enough to fit within half a mobile phone screen (`schema: "2.0"`).

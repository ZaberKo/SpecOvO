# Delta: Linear-Grade CardKit 2.0 Config & Dashboard Cards + Top `chat_tab` Full-Screen Project Board Cloud Doc

## Purpose & Scope

Owns SpecOvO's Linear-grade interactive Feishu CardKit JSON 2.0 (`"schema": "2.0"`) governance panels — the **Global Config Card** (`Global Admin` DM -> `~/.specovo/config.jsonc`), the **Project Config Card** (bound group sub-thread -> `projects/<project>/config.jsonc`), and the **Project Workflows Dashboard Card** — paired with an auto-maintained Linear-style full-screen **Project Board Cloud Doc** (`docx`) mounted directly on each bound project group's top **Chat Tab (`chat_tab`)** and linked from the Dashboard Card (`[ Full Screen ↗ ]`) so users get both crisp inline action cards and a full-screen multi-workflow overview inside the Feishu client without any custom web server.

## Concepts & State

- **Linear-Grade Visual Design Language Across All Cards**:
  - Restrained low-saturation palette using CardKit 2.0 `interactive_container` (`corner_radius: "8px"`, `has_border: true`, `border_color: "grey"`, `padding`, subtle `background_style` adapting automatically to Feishu light/dark themes) so each workflow item or config group reads as a clean Linear row/card rather than raw bold text over `<hr>` lines.
  - Crisp `column_set` horizontal alignment: left title + `ud_icon` vector icon, right-aligned low-saturation `text_tag` status/risk pills (`neutral`, `blue`, `indigo`, `turquoise`, `green`, `yellow`, `red`), compact `notation` secondary metadata line (branch, base ref, requester, timestamp, active harness override), and subtle `size: "tiny" | "small"` secondary action buttons.
- **In-Thread Project Config Card Delivery**:
  - Summoned via `@<actual-bot-name>` in a bound group (posted inside that sub-thread) or by clicking `[ Project Config ]` on the pinned Project Workflows Dashboard Card (posted as a reply inside the pinned Dashboard Card's sub-thread `dashboardMessageId` so main group chat stays spotless).
  - Includes optional `workflow.idleTimeoutMinutes` and `development.herdrIdleTimeoutMinutes` inputs inside the expandable Advanced section alongside role settings.
- **Full-Screen Project Board Cloud Doc + Group `chat_tab` Integration**:
  - Because Feishu message cards are bounded to the chat column width, SpecOvO maintains 1 dedicated **Project Board Cloud Doc** (`boardDocToken` in `projects/<project>/project.jsonc`) formatted as a clean full-screen Linear-style overview (`Active`, `Awaiting Approval`, `Recent History`, branch anchors, summaries, and direct Review Cloud Doc links), automatically mounted as a top **Chat Tab (`chat_tab`, `tab_type: "doc"`)** in the project group via Feishu `im.v1.chatTab` OpenAPI (`boardChatTabId` persisted in `project.jsonc`, degrading gracefully if `chat_tab` permission is absent) and linked via `[ Full Screen ↗ ]` in the Dashboard Card header.

## MODIFIED Requirements

### Interactive Global & Project Config Cards with Unified 4-Role Form & Authenticated `provider/model` Selectors

SpecOvO MUST render the Global Config Card (in `Global Admin` DM) and Project Config Card (inside bound-group sub-threads) with Linear-grade CardKit 2.0 visual craft (`"schema": "2.0"`, `element_id <= 20` chars, `<= 200` tagged nodes, zero `form` inside `collapsible_panel`), loading all 4 roles (`Orchestrator`, `Subagent`, `Coder`, `Reviewer`) in one compact unified `form` with one `[ Save ]` submit button, `auth.json`-filtered searchable `provider/model` dropdowns for `Orchestrator`/`Subagent`, free-text `Model` inputs for `Coder`/`Reviewer`, optional `idleTimeoutMinutes` / `herdrIdleTimeoutMinutes` fields in the expandable Advanced view, bordered utility buttons (`[ Refresh ]`, `[ + Advanced ]`, `[ Reset to Global ]` / `[ Reset Inherited ]`) outside `form`, and deterministic backend `operator.open_id` RBAC (`globalAdmins` for Global Config; group `Maintainer`s for Project Config). Clicking `[ Project Config ]` on a group's pinned Dashboard Card MUST deliver the Project Config Card inside that Dashboard Card's sub-thread (`reply_in_thread: true`) rather than spamming the main group chat.

- **Scenario: Clicking `[ Project Config ]` on the pinned Dashboard Card opens the Config Card inside the sub-thread**
  - **WHEN** a `Maintainer` clicks `[ Project Config ]` on the group's pinned Project Workflows Dashboard Card (or asks `@SpecOvO` in a thread to edit project config)
  - **THEN** SpecOvO replies inside the sub-thread (`reply_in_thread: true`) with the Linear-grade Project Config Card, leaving the main group timeline uncluttered, and persists validated changes atomically to `projects/<project>/config.jsonc`.

### Auto-Maintained Pinned & On-Demand Linear-Grade Project Workflows Dashboard Card with Top `chat_tab` Full-Screen Board Doc
Replaces: ### Auto-Maintained Pinned & On-Demand Project Workflows Dashboard Card

SpecOvO MUST maintain 1 pinned Linear-grade CardKit 2.0 **Project Workflows Dashboard Card** per bound project group (plus on-demand copies via `specovo-bot card dashboard`) paired with an auto-synced full-screen **Project Board Cloud Doc** mounted on the group's top `chat_tab`:
- **Linear-Grade Row Containers & Controls**: Render filter pills (`Active`, `Awaiting Approval`, `History` with live counts), a header/toolbar `[ Full Screen ↗ ]` button opening the Project Board Cloud Doc directly inside the Feishu client (full-screen / side-split without external browser redirects) alongside `[ Project Config ]` and `[ Refresh ]`, and render each workflow inside its own `interactive_container` (`corner_radius: "8px"`, `has_border: true`, `padding`, clean `column_set` header with workflow title/slug + right-aligned `text_tag` stage/risk pills, compact `notation` branch/requester/override subtitle, direct Review Doc link, requester/`Maintainer` 2-step `[ Abandon ]`, and `Maintainer`-only 2-step single-repo `[ Revert ]` on merged items; obsolete DM `[ Send Approval Card ]` buttons are removed since Approval Cards live directly in-thread).
- **Top `chat_tab` Full-Screen Board Cloud Doc Sync**: On project initialization and whenever any workflow state changes, SpecOvO SHALL create or update the project's **Project Board Cloud Doc** (`boardDocToken`) with all active, awaiting-approval, and historical workflows, and ensure a top Feishu group **Chat Tab** (`im.v1.chatTab`, `tab_type: "doc"`, persisted via `boardChatTabId`) points to it so team members can open the full-screen board with 1 click from the top of the Feishu group at any time.

- **Scenario: Project initialization pins the Linear-grade Dashboard Card, mounts the top `chat_tab` Full-Screen Board Doc, and keeps both synced**
  - **WHEN** a Group `Maintainer` initializes project `evoclass-viewer` and workflows transition across `intake`, `plan_review`, `coding`, and `merged`
  - **THEN** SpecOvO pins the Linear-grade Dashboard Card (rendering each workflow in a rounded bordered `interactive_container` with `text_tag` badges and `[ Full Screen ↗ ]`), creates/updates the full-screen Project Board Cloud Doc and mounts it on the group's top `chat_tab`, and refreshes both surfaces in-place on every workflow transition.

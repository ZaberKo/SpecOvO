# Native CardKit 2.0 Global/Project Config Cards & Project Changes Dashboard Card

## Purpose & Scope

Owns SpecOvO's interactive in-chat Feishu CardKit JSON 2.0 (`"schema": "2.0"`) governance panels replacing Feishu Bitable completely: the **Global Config Card** (`~/.specovo/config.jsonc`), the **Project Config Card** (`projects/<id>/config.jsonc`), and the **Project Changes Dashboard Card** (per-project task radar, Cloud Doc jump links, DM approval dispatch, abandon, and `Maintainer`-only 2-step paired `git revert`), including deterministic `operator.open_id` RBAC and local-first `.jsonc` persistence. Excludes browser-based web consoles and Bitable APIs.

## Concepts & State

- **Zero Browser Redirects**: All dropdowns, inputs, tab switches, pagination, save/reset actions, and confirmation dialogs execute inline inside the Feishu client over `card.action.trigger` WebSocket callbacks.
- **3 Native CardKit 2.0 Control Panels**:
  1. **Global Config Card**: Summoned via Bot DM `/config` (and linked directly after `/claim <token>`), editable strictly by `feishu.jsonc` `globalAdmins`, reading/writing `~/.specovo/config.jsonc`.
  2. **Project Config Card**: Summoned in a bound project group via `@<bot-name> config` or the Project Changes Dashboard Card's `[ Project Config ]` button, editable strictly by project `Maintainer`s (`owner_id` + `chat_managers`), reading/writing `~/.specovo/projects/<id>/config.jsonc` while displaying effective inherited global values.
  3. **Project Changes Dashboard Card**: One auto-maintained pinned card per bound project group (tracked via `dashboardCardId` / `dashboardMessageId` in `projects/<id>/project.jsonc`, updated in-place on task stage/role changes) plus on-demand `@<bot-name> board` cards.
- **Role-Tailored Config Forms**:
  - `workflow` roles (`Orchestrator`, `Subagent`): `Provider` `select_static` dropdown (all `@earendil-works/pi-ai` providers + configured custom providers) dynamically cascading to that provider's `Model` `select_static` dropdown (with optional custom model input fallback), `Thinking Level` `select_static` (`off|minimal|low|medium|high|xhigh|max`), and optional advanced workflow JSON input (`baseUrl`, `apiKeyEnvVar`, `maxTurns`, etc.).
  - `development` roles (`Coder`, `Reviewer`): `Harness` `select_static` (`claude|codex|agy|pi`), free-text `Model` `input` (blank = harness default), `Thinking Level` `select_static`, `Permission` `select_static` (`auto|ask|bypass`), and `Extra CLI Args` `input`.

## Requirements & Scenarios

### Interactive Global & Project Config Cards with Cascading `Provider -> Model` Dropdowns

SpecOvO MUST render Global Config (DM `/config`) and Project Config (group `@<bot-name> config` or Dashboard `[ Project Config ]`) as compact, polished CardKit JSON 2.0 (`"schema": "2.0"`, all `element_id`s `<= 20` chars, zero `form` inside `collapsible_panel`) interactive cards:
- **Compact 4-Role Summary + Single-Role Tab Editor**: Display a scannable summary of all 4 effective roles (`Orchestrator`, `Subagent`, `Coder`, `Reviewer`, clearly indicating inherited vs. overridden values) alongside a 4-role selector row expanding **one** role's tailored editor at a time so cards stay compact and clutter-free.
- **Live Cascading `Provider -> Model` Selection**: For `Orchestrator` and `Subagent`, selecting a new `Provider` MUST immediately re-render the card in-place via `card.action.trigger` with that exact provider's `@earendil-works/pi-ai` model list (capped sensibly for mega-aggregators while preserving any custom model ID). For `Coder` and `Reviewer`, `Model` MUST be a free-text `input` (blank means harness default) with no cross-namespace coupling to workflow providers.
- **1-Click Inheritance Reset**: `Subagent` (inherits `Orchestrator`), `Reviewer` (inherits `Coder`), and all 4 roles on a Project Config Card (inherit global `config.jsonc`) MUST expose a 1-click `[ Reset to Inherited ]` / `[ Reset to Global ]` action that clears override keys cleanly from `.jsonc`.
- **Deterministic Backend Validation & RBAC**: Every mutating `card.action.trigger` callback MUST verify `operator.open_id` against `feishu.jsonc` `globalAdmins` (Global Config) or `project.jsonc` `maintainers` (Project Config), validate against `ConfigSchema` + `assertNoEmbeddedSecrets` + `resolveEffectiveConfigFromLayers`, persist atomically to `.jsonc` (leaving `.env` completely invisible), and return an updated card plus toast feedback. Unauthorized clicks MUST be rejected with a clear toast without mutating disk.

- **Scenario: Global Admin switches `Orchestrator` provider and saves a new model inline**
  - **WHEN** a `globalAdmin` sends `/config` in Bot DM, switches `Orchestrator` `Provider` from `deepseek` to `anthropic`, picks an Anthropic model from the refreshed dropdown, sets `Thinking Level` to `high`, and clicks `[ Save ]`
  - **THEN** the card updates inline inside Feishu without opening a browser, persists the validated settings atomically to `~/.specovo/config.jsonc`, and displays a confirmation toast.
- **Scenario: Project Member clicks `[ Save ]` on a Project Config Card**
  - **WHEN** a non-`Maintainer` group member interacts with a Project Config Card and clicks `[ Save ]` or `[ Reset to Global ]`
  - **THEN** backend TypeScript rejects the mutation with a permission toast and leaves `projects/<id>/config.jsonc` untouched.
- **Scenario: Maintainer edits `Coder` free-text model and resets a project override**
  - **WHEN** a `Maintainer` switches to the `Coder` tab on the Project Config Card, sets `Harness = "codex"`, types `"gpt-5-codex"` into the free-text `Model` input, clicks `[ Save ]`, and later clicks `[ Reset to Global ]`
  - **THEN** `projects/<id>/config.jsonc` first records `{ development: { coder: { harness: "codex", model: "gpt-5-codex" } } }` and upon reset removes the override so the card displays the inherited global `Coder` config.

### Auto-Maintained Pinned & On-Demand Project Changes Dashboard Card

SpecOvO MUST replace `Changes Flow Table` with a native CardKit JSON 2.0 **Project Changes Dashboard Card** per bound project group:
- **Pinned Live Card + On-Demand Summon**: On project initialization/binding and whenever any task state changes (`intake`, `plan_review`, `coding`, `verifying`, `outcome_review`, `blocked`, `merged`, `abandoned`, `reverted`), SpecOvO SHALL create or update **1 single pinned Dashboard Card** in-place (`cardkit.v1.card.update`, storing `dashboardCardId` and `dashboardMessageId` in `projects/<id>/project.jsonc` and pinning it in the group via Feishu pin/top-notice API when permitted). Any member may also post `@<bot-name> board` to summon a fresh interactive Dashboard Card at the bottom of the group chat, and the Dashboard MUST expose a `[ Project Config ]` shortcut button.
- **Filtered Tabs & Pagination**: Provide clean filter tabs (`Active`, `Awaiting Approval`, `History`) with counts and pagination (5 items per page) so large project histories remain scannable within one screen.
- **Stage-Aware Per-Change Actions & Strict RBAC**:
  - Every item shows stage badge, risk tier (`🟢`/`🟡`/`🔴`), change title/slug, requester, optional compact active thread `Coder`/`Reviewer` override tag, and a direct Review Cloud Doc link (when present).
  - `plan_review` / `outcome_review` items expose **`[ Send Approval Card ]`** (`Maintainer`-only), dispatching/re-sending the full 3-tier anti-rubber-stamp DM approval card to the clicking `Maintainer` (keeping gate approvals centralized in anti-rubber-stamp DM cards rather than weak grid clicks).
  - Active items expose **`[ Abandon ]`** (authorized strictly for the task requester or a `Maintainer`, with in-card confirmation -> halts active `Subagent`/`Herdr` session and tears down worktrees).
  - `merged` items in `History` expose **`[ Revert ]`** (**`Maintainer`-only**, requiring a 2-step in-card confirmation before executing paired `Spec` + `Code` `git revert` and updating the item to `Reverted` or reporting conflict safely).

- **Scenario: Maintainer triggers 2-step paired `git revert` from the Project Changes Dashboard Card**
  - **WHEN** a `Maintainer` switches the Project Changes Dashboard Card to `History`, clicks `[ Revert ]` on a `merged` change, and confirms `[ Confirm Revert ]`
  - **THEN** backend TypeScript verifies `Maintainer` identity, runs paired `Spec` + `Code` `git revert`, updates `state/<slug>.jsonc` to `reverted`, and refreshes the Dashboard Card in-place; if a non-`Maintainer` clicks `[ Revert ]`, it is rejected with a permission toast.
- **Scenario: Member filters Dashboard tabs and views Review Cloud Doc without modifying state**
  - **WHEN** a regular group `Member` switches between `Active` and `History` tabs or clicks `[ Next ]` on the Project Changes Dashboard Card
  - **THEN** the card re-renders in-place with the requested slice, while `[ Send Approval Card ]`, `[ Revert ]`, and other members' `[ Abandon ]` actions remain strictly gated by backend `operator.open_id` verification.

## UX & Taste Constraints

- All cards MUST conform to CardKit JSON 2.0 (`"schema": "2.0"`), obey the `<= 20`-char `element_id` rule validated by `assertValidCardV2Schema`, and never nest `form` inside `collapsible_panel`.
- Prioritize clear visual hierarchy: crisp colored headers, compact key-value summaries, clean dividers, explicit empty-state copy, and zero raw JSON dumps unless expanding advanced options.

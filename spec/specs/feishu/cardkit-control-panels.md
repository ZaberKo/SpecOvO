# Native CardKit 2.0 Global/Project Config Cards & Project Workflows Dashboard Card

## Purpose & Scope

Owns SpecOvO's interactive in-chat Feishu CardKit JSON 2.0 (`"schema": "2.0"`) governance panels: the **Global Config Card** (`~/.specovo/config.jsonc`), the **Project Config Card** (`projects/<project>/config.jsonc`), and the **Project Workflows Dashboard Card** (per-project workflow radar, Cloud Doc jump links, DM approval dispatch, abandon, and `Maintainer`-only 2-step paired `git revert`), including deterministic `operator.open_id` RBAC and local-first `.jsonc` persistence. Excludes browser-based web consoles and Bitable APIs.

## Concepts & State

- **Zero Browser Redirects**: All dropdowns, inputs, tab switches, pagination, save/reset actions, and confirmation dialogs execute inline inside the Feishu client over `card.action.trigger` WebSocket callbacks.
- **3 Native CardKit 2.0 Control Panels**:
  1. **Global Config Card**: Summoned naturally in Bot DM (e.g., asking the Bot in natural language to open/edit global config, and also delivered automatically right after `/claim <token>`), editable strictly by `feishu.jsonc` `globalAdmins`, reading/writing `~/.specovo/config.jsonc`.
  2. **Project Config Card**: Summoned naturally in a bound project group (mentioning `@<bot-name>` in natural language to view/edit project config, or clicking the Project Workflows Dashboard Card's `[ Project Config ]` button) or in Bot DM with project membership verification, editable strictly by project `Maintainer`s (`owner_id` + `chat_managers`), reading/writing `~/.specovo/projects/<project>/config.jsonc` while displaying effective inherited global values.
  3. **Project Workflows Dashboard Card**: One auto-maintained pinned card per bound project group (tracked via `dashboardCardId` / `dashboardMessageId` in `projects/<project>/project.jsonc`, updated in-place on workflow stage/role changes) plus on-demand cards summoned naturally via `@<bot-name>` in the group or via Bot DM for accessible projects.
- **Role-Tailored Config Forms**:
  - `workflow` roles (`Orchestrator`, `Subagent`): one unified searchable `Provider / Model` `select_static` dropdown (`provider/model`, e.g. `deepseek/deepseek-flash`, `openai/gpt-5.4`, `zai/glm-5.4`) populated exclusively from **authenticated providers in `auth.json`** (`~/.specovo/auth.json` + host `~/.pi/agent/auth.json` fallback, always retaining the currently configured `provider/model` so existing configs never break), paired with `Thinking Level` `select_static` (`off|minimal|low|medium|high|xhigh|max`), plus an optional expandable Advanced workflow input (`provider/model` override or JSON `{provider, model, baseUrl, apiKeyEnvVar, maxTurns, ...}`).
  - `development` roles (`Coder`, `Reviewer`): `Harness` `select_static` (`claude|codex|agy|pi`), free-text `Model` `input` (blank = harness default), `Thinking Level` `select_static`, `Permission` `select_static` (`auto|ask|bypass`), and `Extra CLI Args` `input` (in Advanced).

## Requirements & Scenarios

### Interactive Global & Project Config Cards with Unified 4-Role Form & Authenticated `provider/model` Selectors

SpecOvO MUST render Global Config (summoned naturally in Bot DM) and Project Config (summoned naturally via `@<bot-name>` in a bound group, in DM for an accessible project, or via Dashboard `[ Project Config ]`) as compact, polished CardKit JSON 2.0 (`"schema": "2.0"`, all `element_id`s `<= 20` chars, total tagged nodes `<= 200`, zero `form` inside `collapsible_panel`) interactive cards:
- **Unified All-4-Roles Single Form & Single `[ Save ]` Button**: Load all 4 roles (`Orchestrator`, `Subagent`, `Coder`, `Reviewer`) together inside **one single CardKit 2.0 `form`** using a compact multi-column layout (zero laggy per-role tab switching) with **one single `[ Save ]` primary submit button** inside `form` that validates and persists all 4 roles atomically. Unmodified roles matching their inherited baseline (`Subagent` matching `Orchestrator`, `Reviewer` matching `Coder`, or project roles matching global defaults) MUST stay cleanly inherited without polluting `.jsonc` with redundant overrides.
- **Authenticated `auth.json` `provider/model` Enumeration (Zero Inside-Form Callback Lag)**: Because Feishu CardKit 2.0 buffers child inputs inside `form` without firing per-select change callbacks, `Orchestrator` and `Subagent` MUST enumerate models directly in a single searchable `provider/model` `select_static` dropdown filtered strictly to **providers authenticated in `auth.json`** (`~/.specovo/auth.json` and `~/.pi/agent/auth.json`, always retaining the currently configured `provider/model` with a clear `(not logged in)` indicator if unauthenticated). Any arbitrary `provider/model` or custom endpoint JSON remains supported via the expandable Advanced section. For `Coder` and `Reviewer`, `Model` MUST be a free-text `input` (blank means harness default) with no cross-namespace coupling to workflow providers.
- **Bordered Utility Action Bar Outside `form`**: Place bordered `type: "default"` utility buttons right below `form` (`[ Refresh ]` to reload `config.jsonc` and `auth.json` providers, `[ + Advanced ]` / `[ Hide Advanced ]`, and 1-click `[ Reset to Global ]` on Project Config Cards or `[ Reset Inherited ]` on Global Config Cards) so every button renders with clear button chrome and fires `card.action.trigger` reliably outside `form` buffering.
- **Deterministic Backend Validation & RBAC**: Every mutating `card.action.trigger` callback MUST verify `operator.open_id` against `feishu.jsonc` `globalAdmins` (Global Config) or `project.jsonc` `maintainers` (Project Config), validate against `ConfigSchema` + `assertNoEmbeddedSecrets` + `resolveEffectiveConfigFromLayers`, persist atomically to `.jsonc` (leaving `.env` completely invisible), and return an updated card plus toast feedback. Unauthorized clicks MUST be rejected with a clear toast without mutating disk.

- **Scenario: Global Admin edits `Orchestrator` and `Coder` together and saves once inline**
  - **WHEN** a `globalAdmin` asks the Bot in natural language in DM to open global config, picks an authenticated `openai/<model>` entry from the `Orchestrator` searchable `provider/model` dropdown (filtered to `auth.json` providers), adjusts `Coder` harness/model in the same card, and clicks the single `[ Save ]` button
  - **THEN** all 4 roles load without tab-switching or cascading round trips, unauthenticated providers do not clutter the dropdown, the card updates inline inside Feishu without opening a browser, persists the validated settings atomically to `~/.specovo/config.jsonc` (leaving untouched `Subagent`/`Reviewer` cleanly inherited), and displays a confirmation toast.
- **Scenario: Project Member clicks `[ Save ]` on a Project Config Card**
  - **WHEN** a non-`Maintainer` group member interacts with a Project Config Card and clicks `[ Save ]` or `[ Reset to Global ]`
  - **THEN** backend TypeScript rejects the mutation with a permission toast and leaves `projects/<project>/config.jsonc` untouched.
- **Scenario: Maintainer edits `Coder` free-text model and resets project overrides**
  - **WHEN** a `Maintainer` opens the Project Config Card, sets `Coder` `Harness = "codex"` and types `"gpt-5-codex"` into the free-text `Model` input, clicks `[ Save ]`, and later clicks `[ Reset to Global ]`
  - **THEN** `projects/<project>/config.jsonc` first records only the overridden `{ development: { coder: { harness: "codex", model: "gpt-5-codex" } } }` (without copying unchanged global roles) and upon reset clears overrides so the card displays inherited global values.

### Auto-Maintained Pinned & On-Demand Project Workflows Dashboard Card

SpecOvO MUST provide a native CardKit JSON 2.0 **Project Workflows Dashboard Card** per bound project group:
- **Pinned Live Card + On-Demand Summon**: On project initialization/binding and whenever any workflow state changes (`intake`, `plan_review`, `coding`, `verifying`, `outcome_review`, `blocked`, `merged`, `abandoned`, `reverted`), SpecOvO SHALL create or update **1 single pinned Dashboard Card** in-place (`cardkit.v1.card.update`, storing `dashboardCardId` and `dashboardMessageId` in `projects/<project>/project.jsonc` and pinning it in the group via Feishu pin/top-notice API when permitted). Any member may also ask `@<bot-name>` in natural language to open/show the project dashboard at the bottom of the group chat (or in DM for accessible projects), and the Dashboard MUST expose a `[ Project Config ]` shortcut button (routing back to DM or the group matching the card context).
- **Filtered Tabs & Pagination**: Provide clean filter tabs (`Active`, `Awaiting Approval`, `History`) with counts and pagination (5 items per page) so large project histories remain scannable within one screen.
- **Stage-Aware Per-Workflow Actions & Strict RBAC**:
  - Every item shows stage badge, risk tier (`🟢`/`🟡`/`🔴`), workflow slug/title, requester, optional compact active thread `Coder`/`Reviewer` override tag, and a direct Review Cloud Doc link (when present).
  - `plan_review` / `outcome_review` items expose **`[ Send Approval Card ]`** (`Maintainer`-only), dispatching/re-sending the full 3-tier anti-rubber-stamp DM approval card to the clicking `Maintainer` (keeping gate approvals centralized in anti-rubber-stamp DM cards rather than weak grid clicks).
  - Active items expose **`[ Abandon ]`** (authorized strictly for the workflow requester or a `Maintainer`, with in-card confirmation -> halts active `Subagent`/`Herdr` session and tears down worktrees).
  - `merged` items in `History` expose **`[ Revert ]`** (**`Maintainer`-only**, requiring a 2-step in-card confirmation before executing paired `Spec` + `Code` `git revert` and updating the item to `Reverted` or reporting conflict safely).

- **Scenario: Maintainer triggers 2-step paired `git revert` from the Project Workflows Dashboard Card**
  - **WHEN** a `Maintainer` switches the Project Workflows Dashboard Card to `History`, clicks `[ Revert ]` on a `merged` workflow, and confirms `[ Confirm Revert ]`
  - **THEN** backend TypeScript verifies `Maintainer` identity, runs paired `Spec` + `Code` `git revert`, updates `state/<slug>.jsonc` to `reverted`, and refreshes the Dashboard Card in-place; if a non-`Maintainer` clicks `[ Revert ]`, it is rejected with a permission toast.
- **Scenario: Member filters Dashboard tabs and views Review Cloud Doc without modifying state**
  - **WHEN** a regular group `Member` switches between `Active` and `History` tabs or clicks `[ Next ]` on the Project Workflows Dashboard Card
  - **THEN** the card re-renders in-place with the requested slice, while `[ Send Approval Card ]`, `[ Revert ]`, and other members' `[ Abandon ]` actions remain strictly gated by backend `operator.open_id` verification.

## UX & Taste Constraints

- All cards MUST conform to CardKit JSON 2.0 (`"schema": "2.0"`), obey the `<= 20`-char `element_id` and `<= 200` tagged-node rules validated by `assertValidCardV2Schema`, and never nest `form` inside `collapsible_panel`.
- **Zero Host Path Disclosure in Feishu UI**: Feishu cards, toasts, and bot chat replies MUST NOT expose server filesystem paths or internal config file paths (`~/.specovo/...`, `projects/<project>/config.jsonc`, `.env`, `feishu.jsonc`, `auth.json`, `/home/...`).
- Prioritize clear visual hierarchy: crisp colored headers, compact key-value summaries, clean dividers, explicit empty-state copy, and zero raw JSON dumps unless expanding advanced options.

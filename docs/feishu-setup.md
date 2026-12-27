# Feishu / Lark Setup Guide

SpecOvO runs **one global Feishu Bot** (`~/.specovo/feishu.jsonc` + `0600` `~/.specovo/.env`) across all projects on a Linux host (requiring **Node.js 26 LTS**, **`Git >= 2.30`** for startup `git worktree repair`, **`bwrap`**, and **`herdr`**). Each Target Code Repository binds **1:1 to a dedicated Feishu group (`chatId`)**, keeping `<repo>/spec/` natively inside the repository alongside flattened worktrees, Cloud Docs mirrors, a top **`chat_tab` Project Board Cloud Doc**, and Linear-grade CardKit 2.0 cards.

All Feishu events and card callbacks arrive over **Feishu WebSocket Long Connections (`WSClient`)**—your Linux host does **not** need a public IP address, TLS domain, or inbound firewall port.

---

## 1. Create the Global Self-Build App & Enable Bot

1. Open the [Feishu Open Platform](https://open.feishu.cn/app) (or [Lark Developer Console](https://open.larksuite.com/app) for international tenants).
2. Click **Create Custom App** (for example, `SpecOvO`), and open the app settings.
3. Under **Credentials & Basic Info**, copy:
   - **App ID** (`cli_...`) -> stored in `~/.specovo/feishu.jsonc` (`appId`).
   - **App Secret** -> stored exclusively in `0600` `~/.specovo/.env` (`FEISHU_APP_SECRET`) via `specovo setup`.
4. Under **Add Features**, enable **Bot**.

---

## 2. Configure API Permissions (Scopes)

Under **Permissions & Scopes -> Batch import/export permissions -> Import Permissions**, paste the JSON below to enable all required **Tenant (App)** scopes in one step:

```json
{
  "scopes": {
    "tenant": [
      "im:message",
      "im:message:send_as_bot",
      "im:message.group_at_msg:readonly",
      "im:message.p2p_msg:readonly",
      "im:message.group_msg",
      "im:message.pins:read",
      "im:message.pins:write_only",
      "im:resource",
      "im:chat:readonly",
      "im:chat.members:read",
      "im:chat.members:bot_access",
      "im:chat.tabs:write_only",
      "im:chat.top_notice:write_only",
      "cardkit:card:write",
      "cardkit:card:read",
      "docx:document",
      "drive:drive",
      "docs:document.comment:read",
      "docs:document.comment:create",
      "docs:document.comment:update",
      "docs:permission.member",
      "docs:permission.setting",
      "wiki:wiki:readonly",
      "sheets:spreadsheet:readonly",
      "bitable:app:readonly",
      "contact:contact.base:readonly"
    ],
    "user": []
  }
}
```

| Feature Area | Scopes (Tenant / App) | Used By |
| --- | --- | --- |
| **Messaging & CardKit** | `im:message`, `im:message:send_as_bot`, `im:message.group_at_msg:readonly`, `im:message.p2p_msg:readonly`, `im:message.group_msg`, `im:resource`, `cardkit:card:write`, `cardkit:card:read` | Group `@<bot-name>` sub-threads, native bound-group multimodal attachments (`image`, `file`, inline `post` media & `post.files` streamed into `projects/<project>/artifacts/attachments/`) and lossless `<quote>` resolution (including CardKit 2.0 bot cards via `state/bot-cards.json`), `StreamingReplyCard` (`pi`-style `Thinking` + `Tool` + `Answer` blocks), thread progress cards, in-thread `ApprovalCard`s, Global/Project Config Cards, and the canonical pinned `Project Board` Dashboard Card. |
| **Group Pinning, Top Notice & Chat Tab** | `im:message.pins:read`, `im:message.pins:write_only`, `im:chat.top_notice:write_only`, `im:chat.tabs:write_only` | Adds the canonical **Project Board** card to the group's Pinned list (`im.v1.pins`), asserts the sticky group **Top Notice** ("群置顶") banner (`im.v1.chats.top_notice.put_top_notice`), and auto-mounts the full-screen **Project Board Cloud Doc** (`tab_type: "doc"`) on the top `chat_tab` (`im.v1.chatTab`). If any of these optional scopes are omitted, SpecOvO degrades gracefully and the board remains accessible via `[ Board ↗ ]` on the Dashboard Card. |
| **Group Roster & Live Role Checks** | `im:chat:readonly`, `im:chat.members:read`, `im:chat.members:bot_access` | Live `Owner` + `Group Admins` -> `Maintainer` and regular member -> `Member` verification (including unbound-group `init` checks via `im.v1.chat.get`). |
| **Cloud Docs (`docx`)** | `docx:document` (`docx:document:create`, `docx:document:readonly`) | 1:1 `<repo>/spec/` Cloud Docs mirror, single-page folded Review Cloud Docs, and the full-screen **Project Board Cloud Doc**. |
| **Drive, Media & Comments** | `drive:drive`, `docs:document.comment:read`, `docs:document.comment:create`, `docs:document.comment:update`, `docs:permission.member`, `docs:permission.setting` | Cloud Docs folders, uploading `projects/<project>/artifacts/` verification screenshots, batch inline selection comments, and link sharing controls. |
| **Bundled `lark-cli` Knowledge & Contact Lookup *(Read-Only)*** | `wiki:wiki:readonly`, `sheets:spreadsheet:readonly`, `bitable:app:readonly`, `contact:contact.base:readonly` | Read-only Feishu Wiki, Sheets, Bitable, and basic contact lookups via the bundled `lark-cli` Bot profile (`~/.specovo/lark-home/`). |

---

## 3. Subscribe to Events & Card Callbacks (Long Connection)

Under **Events & Callbacks**:

1. Set **Subscription Mode** to **Receive events through persistent connection (WebSocket / Long Connection)**.
   - Note: Feishu requires a live WebSocket client once when saving Long Connection mode. Run `specovo setup` and start `specovo start` while clicking Save in the console.
2. Add these **Events**:
   - `im.message.receive_v1` — Group `@<bot-name>` turns (including unbound-group `Maintainer` initialization and bound-group sub-threads), active thread follow-ups, and Bot DMs (`/claim <token>` + `Global Admin` management).
   - `im.chat.updated_v1` — Group owner transfer and group admin changes.
   - `im.chat.member.user.added_v1` — Member joined a project group.
   - `im.chat.member.user.deleted_v1` — Member removed from a project group.
   - `im.chat.member.user.withdrawn_v1` — Member left a project group.
3. Under **Callbacks**, select **Long Connection** and add:
   - `card.action.trigger` — `ApprovalCard` TextFold zoom bar (`[ Points | Brief | Full ]`), 1-click `[ Approve ]` / 2-step `🔴` override, Config/Dashboard forms, filters, dismissible `[ Close ]`, and progress card controls.
4. Under **Version Management & Release**, publish and approve the app for your team.

---

## 4. Configure `~/.specovo/feishu.jsonc` & `.env` (`specovo setup`)

Run the interactive setup wizard:

```bash
pnpm setup
```

This writes non-secret Bot metadata to `~/.specovo/feishu.jsonc` and saves `FEISHU_APP_SECRET` exclusively to `0600` `~/.specovo/.env`:

```jsonc
// ~/.specovo/feishu.jsonc
{
  "$schema": "./schemas/feishu.schema.json",
  "appId": "cli_xxxxxxxxxxxx",
  "appSecretEnvVar": "FEISHU_APP_SECRET",
  "domain": "feishu",
  // Managed workspace root for zero-path Feishu project binding (defaults to ~/specovo-repos):
  "reposDir": "/home/you/specovo-repos",
  // Optional custom enterprise subdomain for Cloud Docs links:
  // "feishuDomain": "https://acme.feishu.cn",
  "globalAdmins": ["ou_your_admin_open_id"]
}
```

Because SpecOvO uses a single global Feishu App, each user has **one consistent `open_id` (`ou_...`)** across every project group and Global Config.

### Claiming the First Global Admin (`/claim <token>`)

If you left `globalAdmins` empty during `pnpm setup`, starting `pnpm specovo start` prints a single-use 128-bit pairing token (valid for 15 minutes, locked after 5 invalid attempts) in the host terminal:

```text
No Global Admin configured yet. DM the bot in Feishu/Lark within 15 minutes: /claim <32-hex-token>
```

DM `/claim <32-hex-token>` to the Bot in Feishu/Lark. SpecOvO saves your `open_id` into `~/.specovo/feishu.jsonc` `globalAdmins`, permanently closes `/claim`, and sends the **Global Config Card** in DM. Non-`Global Admin` users who DM the Bot later receive a concise redirect to mention `@<bot-name>` in their project group without creating a DM durable session.

### International Lark & Custom Enterprise Subdomains

| Tenant Setup | `domain` | `feishuDomain` | Resulting API Endpoint & Web Links |
| --- | --- | --- | --- |
| Standard Feishu (China) | `"feishu"` (default) | *(omit)* | `open.feishu.cn` API + `https://feishu.cn/docx/...` |
| Standard Lark (International) | `"lark"` | *(omit)* | `open.larksuite.com` API + `https://larksuite.com/docx/...` |
| Enterprise custom web domain | `"feishu"` or `"lark"` | `"https://acme.feishu.cn"` | Matching OpenAPI host + `https://acme.feishu.cn/docx/...` |

---

## 5. Three-Role Governance & Project Group Registration

SpecOvO enforces 3 clean roles deterministically via backend `operator.open_id` checks:

| Role | Source | Capabilities |
| --- | --- | --- |
| **`Global Admin`** | `feishu.jsonc` `globalAdmins` | Bot DM (`/claim <token>`, `Global Config Card`, DM `Project Config Card`, global multi-project status, DM `Project Board` preview, DM `finish --abandon`). |
| **Group `Maintainer`** | Feishu Group Owner (`owner_id`) + Group Admins (`chat_managers`), queried live even in unbound groups | Unbound-group project `init` and `Project Config Card` save/reset (dismissible `[ Close ]` card in main group chat from the pinned `Project Board`, or in-thread via `specovo-bot card config`), plus all bound-group developer capabilities below. |
| **Group `Member`** | Regular members in a bound project group | Equal trusted developer alongside `Maintainer`s across all bound-group `@<bot-name>` sub-threads, `MEMORY.md` & `<repo>` updates, in-thread Approval Card 1-click `[ Approve ]` / 2-step `🔴` override / thread feedback, `specovo-bot` workflow operations, and Workflow Card / Dashboard `[ Abandon ]`, `[ Retry ]`, and 2-step `[ Revert ]`. |

### Path A: Initialize Directly from Feishu/Lark Chat (Group `Maintainer`, Zero Host Paths)

Invite the global Bot to a new unbound group and have the **Group Owner or a Group Admin** mention `@<bot-name>` with a project name or remote Git URL (never a server filesystem path):

```text
@<bot-name> Bind this group to a new project called my-app
```

SpecOvO verifies the sender live as Group `Maintainer` (`im.v1.chat.get`), creates or clones `<reposDir>/my-app` inside `reposDir` (default `~/specovo-repos`), writes `~/.specovo/projects/my-app/project.jsonc` and `MEMORY.md`, cleans up temporary `~/.specovo/durable/unbound/` state, pins the Dashboard Card (asserting both `im.v1.pins` and the sticky group Top Notice when `im:chat.top_notice:write_only` is granted), and auto-mounts the top **`chat_tab` Project Board Cloud Doc** (when `im:chat.tabs:write_only` is granted). Non-`Maintainer`s in an unbound group receive a concise notice explaining that initialization requires a Group Owner or Group Admin.

### Path B: Register Locally via `pnpm specovo init` (Custom Host Paths)

```bash
pnpm specovo init \
  --project my-app \
  --repo /srv/repos/my-app \
  --chat-id oc_xxxxxxxxxxxx \
  --with-config
```

This creates `~/.specovo/projects/my-app/project.jsonc` (repository + group binding, roster, Dashboard & Board Doc tokens) and an optional `~/.specovo/projects/my-app/config.jsonc` (per-project overrides sharing the exact same schema as `~/.specovo/config.jsonc`).

---

## 6. Linear-Grade CardKit 2.0 Cards & Top `chat_tab` Board Doc

All governance runs inline inside Feishu via `card.action.trigger` with deterministic `operator.open_id` verification (secrets in `~/.specovo/.env` are never visible to Feishu or sandboxed agents). SpecOvO maintains one `0700` encrypted `lark-cli` Bot profile at `~/.specovo/lark-home/`:

1. **`StreamingReplyCard`**: Renders `pi`-style `Thinking` + `Tool` + 1-level nested `Subagent` + `Answer` blocks with auto-collapsing thinking/tool/subagent panels and an inline non-destructive **`[ Stop ]`** interrupt button while streaming answers until quiescence (TextFold `[ Points | Brief | Full ]` zoom is strictly on `ApprovalCard` and `Review Cloud Doc`, with zero chat zoom bar).
2. **`ConfigCard` (`Global` & `Project`)**: Unified 4-role single form (`Orchestrator`, `Subagent`, `Coder`, `Reviewer`) with `auth.json`-filtered `provider/model` dropdowns and Advanced `idleTimeoutMinutes` / `herdrIdleTimeoutMinutes` inputs. `Global Config Card` runs in Bot DM (`Global Admin`-only -> `~/.specovo/config.jsonc`); clicking `[ Config ]` on the pinned `Project Board` posts a dismissible (`[ Close ]`) `Project Config Card` directly in the main group chat, while invoking `specovo-bot card config` inside a thread replies in-thread (`Maintainer`-only save/reset -> `projects/<project>/config.jsonc`).
3. **`ProjectDashboardCard`** (canonical pinned board per bound group + DM preview): Headerless Linear-grade rounded `interactive_container` rows with `Active` / `Review` / `History` pills, `[ Board ↗ ]` opening the **Project Board Cloud Doc** (also mounted on the group's top `chat_tab` when `im:chat.tabs:write_only` is enabled), `[ Config ]`, `[ Refresh ]` (persisting `dashboardTopNoticeMessageId` so `put_top_notice` runs at most once per board message without repeating `"clipped content to top."` notices, retrying only if `dashboardTopNoticePending` is set), and bound-group member 2-step `[ Abandon ]` and 2-step single-repo `[ Revert ]`.
4. **`ThreadProgressCard` (Workflow Card)**: Single in-place vertical 5-verb progress card (`Grill`, `Plan`, `Apply`, `Verify`, `Sync`) auto-`Pin`ned while active and `Unpin`ned on `Merged` / `Abandoned`, with ~30s elapsed heartbeat, collapsible `tasks.md` checklist, `[ Review Doc ↗ ]`, `[ Retry ]`, and 2-step `[ Abandon ]`.
5. **`ApprovalCard`** (in-thread, separate timeline instances for `plan` and `acceptance`): Paired with a single-page folded **Review Cloud Doc**, featuring built-in TextFold zoom (`[ Points | Brief | Full ]`), numbered `1..N` `🟡` items with zero checkboxes or card inputs, bound-group member 1-click `[ Approve ]` / 2-step `🔴` override (queued cleanly if the thread is busy), natural thread replies auto-attaching unresolved Review Doc comments, and automatic `Superseded by Round <N>` / `Closed` locking.

---

## 7. All-in-One Interactive HTML5 Project Board & Macro Workflow Git Graph (Zero Config, Zero Public IP)

SpecOvO automatically renders an **All-in-One Linear-grade HTML5 Project Board & Macro Workflow Git Graph** inside each bound project's `chat_tab` **Project Board Cloud Doc** out of the box — with **zero `opdev` setup**, **zero app review**, **zero inbound server ports or public IP addresses**, and **frugal Feishu Free-Edition quota usage**:

- **Zero-Config Built-In HTML5 Block**: By default (when `gitGraphAddonComponentTypeId` is omitted in `~/.specovo/feishu.jsonc`), SpecOvO writes a single self-contained HTML5 block (`block_type: 40`, Feishu's universal built-in `blk_6358a421bca0001c190a9805`, `<= 480 KB`) unifying `Topology` (macro workflow & branch divergence graph), `Board` (`Needs Decision`, `Active`, `History`), and `Branches` (divergence & conflict matrix) inside one clean interactive view.
- **Workflow-State-Driven Sync (No Background `.git` Polling)**: To preserve Feishu Free Edition's monthly OpenAPI quota and keep the board focused on macro progress rather than intermediate AI micro-commits, SpecOvO syncs the Project Board Cloud Doc strictly on **workflow state transitions** (`Grill`, `Plan Review`, `Apply`, `Verify`, `Acceptance`, `Sync`, `Merged`, `Abandoned`, `Reverted`, `Blocked`), project initialization, and manual **`[ Refresh ]`** clicks on the pinned Dashboard Card — guarded by canonical SHA-256 `boardDataHash` deduplication (`0` `docx` write calls when unchanged).
- **Human Member Display Names**: Requester `ou_...` OpenIDs are resolved to Feishu display names via cached `im.v1.chatMembers.get` lookup across both the HTML5 Project Board and pinned Dashboard Card.

### Optional: Custom `@lark-opdev/cli` Docs Add-on Override

Most teams should leave `gitGraphAddonComponentTypeId` unset to use the zero-config built-in HTML5 Project Board above. If your organization prefers hosting a dedicated custom Feishu Docs Add-on (`opdev upload`) backed by the folded `SPECOVO_GIT_GRAPH_DATA_V1` `docx` data block patched in-place:

1. Build the static Docs Add-on bundle (`dist/addons/feishu-git-graph/`):

   ```bash
   pnpm build
   ```

2. In the [Feishu Open Platform](https://open.feishu.cn/app) console for your SpecOvO Custom App, enable **Docs Add-on** (文档小组件), create a component, copy its **Block Type ID** (`blk_...`), and enable **Auto-Approve / 免审** under **Version Management & Release**.

3. Update `appID` (`cli_...`) and `blockTypeID` (`blk_...`) in `dist/addons/feishu-git-graph/app.json` and `dist/addons/feishu-git-graph/block.json`, upload via `@lark-opdev/cli`, and publish the version:

   ```bash
   npx -y @lark-opdev/cli login
   cd dist/addons/feishu-git-graph
   npx -y @lark-opdev/cli upload
   ```

4. Set `gitGraphAddonComponentTypeId` in `~/.specovo/feishu.jsonc` and restart `specovo`:

```jsonc
// ~/.specovo/feishu.jsonc
{
  "$schema": "./schemas/feishu.schema.json",
  "appId": "cli_xxxxxxxxxxxx",
  "appSecretEnvVar": "FEISHU_APP_SECRET",
  "domain": "feishu",
  "reposDir": "/home/you/specovo-repos",
  "globalAdmins": ["ou_your_admin_open_id"],
  // Optional override: omit to use the zero-config built-in HTML5 Project Board
  "gitGraphAddonComponentTypeId": "blk_xxxxxxxxxxxx"
}
```


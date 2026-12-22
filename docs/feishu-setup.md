# Feishu / Lark Setup Guide

SpecOvO runs **one global Feishu Bot** (`~/.specovo/feishu.jsonc` + `0600` `~/.specovo/.env`) across all projects on a Linux host. Each Target Code Repository binds **1:1 to a dedicated Feishu group (`chatId`)**, receiving its own isolated Spec Repo, dual worktrees, Cloud Docs folder tree, and 2-sheet `Project Control Base`.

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
      "im:resource",
      "im:chat:readonly",
      "im:chat.members:read",
      "im:chat.members:bot_access",
      "cardkit:card:write",
      "cardkit:card:read",
      "docx:document",
      "drive:drive",
      "docs:document.comment:read",
      "docs:document.comment:create",
      "docs:document.comment:update",
      "docs:event:subscribe",
      "docs:permission.member",
      "docs:permission.setting",
      "bitable:app"
    ],
    "user": []
  }
}
```

| Feature Area | Required Scopes (Tenant / App) | Used By |
| --- | --- | --- |
| **Messaging & CardKit** | `im:message`, `im:message:send_as_bot`, `im:message.group_at_msg:readonly`, `im:message.p2p_msg:readonly`, `im:message.group_msg`, `im:resource`, `cardkit:card:write`, `cardkit:card:read` | Group `@<bot-name>` turns, CardKit v1 streaming reply cards, thread progress cards, Maintainer DM approval cards, Bot DM `/config`. |
| **Group Roster & Roles** | `im:chat:readonly`, `im:chat.members:read`, `im:chat.members:bot_access` | Live 1:1 `Owner` + `Group Admins` -> `Maintainer` and regular member -> `Member` sync (`im.chat.get`, `im.chatMembers.get`). |
| **Cloud Docs (`docx`)** | `docx:document` (`docx:document:create`, `docx:document:readonly`) | 1:1 `spec/` Cloud Docs mirror and single-page Gate-1 / Gate-2 folded review documents. |
| **Drive, Media, Events & Comments** | `drive:drive`, `docs:document.comment:read`, `docs:document.comment:create`, `docs:document.comment:update`, `docs:event:subscribe`, `docs:permission.member`, `docs:permission.setting` | Creating `specs/` / `changes/` / `archive/` folders, uploading verification proofs, batch inline review comments, locking link sharing, and subscribing to Bitable events (`drive.file.subscribe`). |
| **Bitable (Base)** | `bitable:app` | Auto-provisioning `SpecOvO Global Config` and per-project `Project Control Base`, syncing 4-row role tables, and enforcing Dual-Lock Layer-1 custom roles. |

---

## 3. Subscribe to Events & Card Callbacks (Long Connection)

Under **Events & Callbacks**:

1. Set **Subscription Mode** to **Receive events through persistent connection (WebSocket / Long Connection)**.
   - Note: Feishu requires a live WebSocket client once when saving Long Connection mode. Run `specovo setup` and start `specovo start` while clicking Save in the console.
2. Add these **Events**:
   - `im.message.receive_v1` — Group `@<bot-name>` turns (including new-project binding), active thread follow-ups, and Bot DMs.
   - `im.chat.updated_v1` — Group owner transfer and group admin changes.
   - `im.chat.member.user.added_v1` — Member joined a project group.
   - `im.chat.member.user.deleted_v1` — Member removed from a project group.
   - `im.chat.member.user.withdrawn_v1` — Member left a project group.
   - `drive.file.bitable_record_changed_v1` — Real-time inbound Bitable edits (Gate-1/2 approvals, task overrides, symmetric config edits, paired revert).
3. Under **Callbacks**, select **Long Connection** and add:
   - `card.action.trigger` — Interactive buttons and checklists on Maintainer DM approval cards and thread progress cards.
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
  // Managed workspace root for zero-path Feishu `@<bot-name> bind` (defaults to ~/specovo-repos):
  "reposDir": "/home/you/specovo-repos",
  // Optional custom enterprise subdomain for Cloud Docs & Bitable links:
  // "feishuDomain": "https://acme.feishu.cn",
  "globalAdmins": ["ou_your_admin_open_id"]
}
```

Because SpecOvO uses a single global Feishu App, each user has **one consistent `open_id` (`ou_...`)** across every project group and `SpecOvO Global Config`.

### Claiming the First Global Admin (`/claim <token>`)

If you left `globalAdmins` empty during `pnpm setup`, starting `pnpm specovo start` prints a single-use 128-bit pairing token (32 lowercase hex chars, valid for 15 minutes, locked after 5 invalid attempts) in the host terminal:

```text
No Global Admin configured yet. DM the bot in Feishu/Lark within 15 minutes: /claim <32-hex-token>
```

DM `/claim <32-hex-token>` to the Bot in Feishu/Lark. SpecOvO verifies the token in constant time, saves your `open_id` into `~/.specovo/feishu.jsonc` `globalAdmins`, permanently closes `/claim`, syncs `SpecOvO Global Config` Base collaborator permissions, and replies with the board link.

### International Lark & Custom Enterprise Subdomains

| Tenant Setup | `domain` | `feishuDomain` | Resulting API Endpoint & Web Links |
| --- | --- | --- | --- |
| Standard Feishu (China) | `"feishu"` (default) | *(omit)* | `open.feishu.cn` API + `https://feishu.cn/docx/...` & `https://feishu.cn/base/...` |
| Standard Lark (International) | `"lark"` | *(omit)* | `open.larksuite.com` API + `https://larksuite.com/docx/...` & `https://larksuite.com/base/...` |
| Enterprise custom web domain | `"feishu"` or `"lark"` | `"https://acme.feishu.cn"` | Matching OpenAPI host + `https://acme.feishu.cn/docx/...` & `https://acme.feishu.cn/base/...` |

---

## 5. Register Project Groups & Repositories (Two Supported Paths)

Create one dedicated Feishu group per Target Repository and invite the global Bot. **Group Owner + Group Admins** automatically map to SpecOvO **`Maintainer`s**; all other members map to **`Member`s**.

### Path A: Register Directly from Feishu/Lark Chat (Global Admin, Zero Host Paths)

With `pnpm specovo start` running, invite the Bot to a new unbound group and have a user listed in `feishu.jsonc` `globalAdmins` post a project name or Git URL (never a server filesystem path):

```text
@<bot-name> bind my-app
```

(Or `@<bot-name> bind https://github.com/org/my-app.git` to clone a remote repository; optional `--id <project-id>` and `--branch <branch>` flags are supported.) SpecOvO creates or clones `<reposDir>/my-app` strictly inside the host-configured `reposDir` (default `~/specovo-repos`, rejecting any arbitrary host paths from chat), writes `~/.specovo/projects/my-app/project.jsonc` bound to that group's `chatId`, syncs the group's `Maintainer`/`Member` roster, and begins first-time project initialization in the thread. Non-`globalAdmins` mentioning `@<bot-name>` in an unbound group receive a concise authorization notice without touching disk.

### Path B: Register Locally via `pnpm specovo init` (Custom Host Paths)

```bash
pnpm specovo init \
  --project my-app \
  --repo /srv/repos/my-app \
  --base-branch main \
  --chat-id oc_xxxxxxxxxxxx \
  --with-config
```

This creates decoupled `~/.specovo/projects/my-app/project.jsonc` (repository + group binding and synced roster/tokens) and an optional `~/.specovo/projects/my-app/config.jsonc` (per-project overrides sharing the exact same schema as `~/.specovo/config.jsonc`).

---

## 6. Symmetric Feishu Bitable Control Boards

Once `specovo start` connects:

1. **Global `lark-home/`**: SpecOvO maintains one `0700` encrypted `lark-cli` Bot profile at `~/.specovo/lark-home/`, isolated from your host user's `~/.lark-cli`.
2. **`SpecOvO Global Config` Base** (`globalAdmins`-only; DM `/config` to the Bot for the link):
   - Single-sheet table with **4 pinned role rows** (`orchestrator`, `subagent`, `coder`, `reviewer`) across 6 columns: `Role`, `Provider / Harness`, `Model`, `Thinking Level`, `Permission`, `Extra (Args / Options)`.
   - Syncs bidirectionally with `~/.specovo/config.jsonc` while `~/.specovo/.env` stays completely invisible to Feishu.
3. **Per-Project `Project Control Base`** (2 sheets, Dual-Lock permissions synced to group `Maintainer`s and `Member`s):
   - **`Changes Flow Table`** (Sheet A): Live task stage, risk tier, Gate-1/2 review doc links & approvals, compact per-task `Coder` / `Reviewer` overrides (e.g., `pi / openai-codex/gpt-5 / high`), and `Maintainer`-only paired `git revert`.
   - **`Project Config Table`** (Sheet B): **Identical 4 pinned rows and 6 columns** as `SpecOvO Global Config`, syncing bidirectionally with `~/.specovo/projects/<id>/config.jsonc`. Blank cells inherit global defaults automatically.

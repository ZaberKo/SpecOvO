# Feishu / Lark Setup Guide

SpecOvO uses **Mode B (1:1 isolation)**: each Target Code Repository binds to its own dedicated Feishu Self-Build App Bot, dedicated Feishu project group, isolated 2-sheet `Project Control Base`, isolated Cloud Docs folder tree, and isolated `lark-home/` CLI profile.

All Feishu events and card callbacks arrive over **Feishu WebSocket Long Connections (`WSClient`)**, so your Linux host does **not** need a public IP address, TLS domain, or inbound firewall port.

---

## 1. Create a Self-Build App & Enable Bot Capability

1. Open the [Feishu Open Platform](https://open.feishu.cn/app) (or [Lark Developer Console](https://open.larksuite.com/app) for international tenants).
2. Click **Create Custom App**, give it a project-specific name (for example, `SpecOvO - Payments`), and open the app settings.
3. Under **Credentials & Basic Info**, copy:
   - **App ID** (`cli_...`) -> goes into `project.jsonc` (`appId`).
   - **App Secret** -> export as an environment variable (never stored in `.jsonc`).
4. Under **Add Features**, enable **Bot**.

---

## 2. Configure API Permissions (Scopes)

Under **Permissions & Scopes** (Tenant / App Identity permissions), enable the scopes below so SpecOvO can manage messages, group rosters, Cloud Docs, inline review comments, image proof uploads, and Bitable control bases:

| Feature Area | Required Scopes (Tenant / App) | Used By |
| --- | --- | --- |
| **Messaging & Cards** | `im:message`, `im:message:send_as_bot`, `im:message.group_at_msg:readonly`, `im:message.p2p_msg:readonly`, `im:message.group_msg` (for Bot context inspection via `lark-cli`), `im:resource` | Group `@Bot` turns, streaming cards, progress cards, Maintainer DM approval cards, Bot DM `/config`. |
| **Group Roster & Roles** | `im:chat:readonly`, `im:chat.members:read` | Live 1:1 `Owner` + `Group Admins` -> `Maintainer` and normal member -> `Member` synchronization (`im.chat.get`, `im.chatMembers.get`). |
| **Bot Identity** | `application:application:self_manage` (or Bot info access for `/open-apis/bot/v3/info`) | Automatic `botOpenId` detection so the Bot is excluded from human member rosters. |
| **Cloud Docs (`docx`)** | `docx:document`, `docx:document:create`, `docx:document:readonly` | 1:1 `spec/` Cloud Docs mirror and single-page Gate-1 / Gate-2 review documents. |
| **Drive, Folders, Media & Comments** | `drive:drive`, `drive:file`, `drive:file:upload`, `docs:document.comment:read`, `docs:document.comment:write`, `docs:permission.member`, `docs:permission.setting` | Creating `specs/` / `changes/` / `archive/` folders, moving archived folders, uploading verification screenshots, reading/creating/resolving inline review comments, locking link sharing, syncing Base collaborators, and subscribing to Bitable record events (`drive.file.subscribe`). |
| **Bitable (Base)** | `bitable:app`, `bitable:app:readonly`, `base:app:create`, `base:table:create`, `base:table:delete`, `base:field:read`, `base:field:create`, `base:field:update`, `base:record:read`, `base:record:create`, `base:record:update`, `base:record:delete`, `base:role:read`, `base:role:create`, `base:role:update` | Auto-provisioning `SpecOvO Global Config` and per-project `Project Control Base`, syncing records, updating dropdown options, and enforcing Dual-Lock Layer-1 custom roles. |

> Feishu periodically consolidates granular `base:*` / `drive:*` scopes depending on tenant edition. If the console offers umbrella scopes (`bitable:app`, `drive:drive`, `docx:document`), enabling them covers the sub-operations above.

---

## 3. Subscribe to Events & Card Callbacks (Long Connection)

Under **Events & Callbacks**:

1. Set **Subscription Mode** to **Receive events through persistent connection (WebSocket / Long Connection)**.
   - Note: Feishu requires at least one live WebSocket client to be running once when saving Long Connection mode in the console. You can either run `specovo start` briefly while saving, or save after completing Step 5.
2. Add these **Events**:
   - `im.message.receive_v1` — Incoming group `@Bot` messages, thread follow-ups, and Bot DMs.
   - `im.chat.updated_v1` — Group owner transfer and group admin (`moderator_list`) changes.
   - `im.chat.member.user.added_v1` — Member joined the project group.
   - `im.chat.member.user.deleted_v1` — Member removed from the project group.
   - `im.chat.member.user.withdrawn_v1` — Member left the project group.
   - `drive.file.bitable_record_changed_v1` — Real-time inbound Bitable edits (approvals, preset overrides, config edits).
3. Under **Callbacks**, select **Long Connection** and add:
   - `card.action.trigger` — Interactive buttons and checklists on Maintainer DM approval cards and thread progress cards.

---

## 4. Publish the App & Create the Project Group

1. Under **Version Management & Release**, create a version, set **Availability** to include your team members and admins, and publish/approve the app.
2. In the Feishu client, create a **dedicated group chat** for this repository (for example, `Proj: my-app`).
3. Invite your project Bot into the group.
4. Assign group roles directly in Feishu:
   - **Group Owner** and **Group Admins** automatically become SpecOvO **`Maintainer`s**.
   - All other human group members automatically become SpecOvO **`Member`s**.
   - Role changes in the Feishu group propagate live to `project.jsonc` and the project's Feishu Base permissions.

---

## 5. Find `chat_id` (`oc_...`) and User `open_id` (`ou_...`)

You can fetch `chat_id` and `open_id` with the bundled `lark-cli` or the Feishu API Explorer:

- **Group `chat_id` (`oc_...`)**:
  - Call `GET /open-apis/im/v1/chats` as your Bot in the Feishu API Explorer (after adding the Bot to the group), or inspect the group's chat list via `lark-cli`.
- **Global Admin `open_id` (`ou_...`)** for `config.jsonc` `globalAdmins`:
  - Call `GET /open-apis/im/v1/chats/:chat_id/members?member_id_type=open_id` as your Bot and copy the `member_id` (`ou_...`) of each Global Machine Admin.
  - Note: `open_id` is **per-app** in Feishu. In multi-project setups where `SpecOvO Global Config` is hosted under the first registered project's Bot, make sure the `globalAdmins` `open_id` belongs to that app (or add each relevant app's `open_id` if you manage multiple apps).

---

## 6. Configure `project.jsonc` & Export Secrets

Scaffold the project config if you have not already:

```bash
specovo init \
  --project my-app \
  --repo /srv/repos/my-app \
  --base-branch main \
  --app-id cli_xxxxxxxxxxxx \
  --chat-id oc_xxxxxxxxxxxx \
  --domain feishu
```

Review `~/.specovo/projects/my-app/project.jsonc`:

```jsonc
{
  "$schema": "../../schemas/project.schema.json",
  "id": "my-app",
  "name": "My App",
  "repoPath": "/srv/repos/my-app",
  "baseBranch": "main",
  "appId": "cli_xxxxxxxxxxxx",
  "appSecretEnvVar": "SPECOVO_FEISHU_APP_SECRET_MY_APP",
  "domain": "feishu",
  // Optional: set if your tenant uses a custom subdomain for Cloud Docs & Bitable links
  // "feishuDomain": "https://acme.feishu.cn",
  "chatId": "oc_xxxxxxxxxxxx",
  "maintainers": [],
  "members": [],
  "initialized": false,
  "defaults": {
    "coder": "cc",
    "reviewer": "codex"
  }
}
```

Export the Bot App Secret in the daemon's environment:

```bash
export SPECOVO_FEISHU_APP_SECRET_MY_APP="your_app_secret"
```

### International Lark & Custom Enterprise Subdomains

| Tenant Setup | `domain` | `feishuDomain` | Resulting API Endpoint & Web Links |
| --- | --- | --- | --- |
| Standard Feishu (China) | `"feishu"` (default) | *(omit)* | `open.feishu.cn` API + `https://feishu.cn/docx/...` & `https://feishu.cn/base/...` |
| Standard Lark (International) | `"lark"` | *(omit)* | `open.larksuite.com` API + `https://larksuite.com/docx/...` & `https://larksuite.com/base/...` |
| Enterprise custom web domain | `"feishu"` or `"lark"` | `"https://acme.feishu.cn"` | Matching OpenAPI host + `https://acme.feishu.cn/docx/...` & `https://acme.feishu.cn/base/...` |

---

## 7. Automatic Provisioning & Control Surfaces

Once `specovo start` connects:

1. **Per-project `lark-home/`**: SpecOvO automatically initializes an isolated `0700` `lark-cli` profile under `~/.specovo/projects/<project-id>/lark-home/` so internal agents can read thread history and Cloud Docs without ever touching your host user's `~/.lark-cli`.
2. **Global Config Base (`SpecOvO Global Config`)**: Auto-provisioned as a single-sheet Bitable (`Global Agent Config`, Row 1 pinned to `orchestrator`) restricted strictly to `config.jsonc` `globalAdmins`. Global Admins can DM the Bot `/config` to receive the direct link.
3. **Project Control Base & Cloud Docs Tree**: On first-time Maintainer `@Bot` onboarding (or Bitable startup sync), SpecOvO provisions:
   - A 1:1 Cloud Docs folder tree (`OVERVIEW`, `CONSTITUTION`, `specs/<domain>/<capability>`, `changes/<slug>/`, `changes/archive/`).
   - An isolated 2-sheet `Project Control Base` (`Changes Flow Table` + `Project Config Table`) with Dual-Lock Layer-1 Feishu permissions synced to the group's `Maintainer` and `Member` rosters.
   - All tokens (`globalConfigBaseToken`, `controlBaseToken`, `cloudDocsRootToken`, table IDs) are written back to `.jsonc` automatically—you do not need to create Bases manually.

# Delta: Clean 3-Role Routing (`Global Admin` DM / Group `Maintainer` Init / Trusted Group Threads), Unified `specovo-bot card` & Authentic TextFold Streaming Cards

## Purpose & Scope

Owns the single global Feishu `WSClient` long connection (`~/.specovo/feishu.jsonc` + `~/.specovo/.env`), 1:1 Feishu-Group-to-Target-Repository routing (`chatId`), initial `/claim <token>` Global Admin DM pairing, `Global Admin`-only Bot DM conversation (`~/.specovo/durable/dm/`), live Group-`Maintainer`-authorized zero-path new-project initialization in unbound groups (`~/.specovo/durable/unbound/`, cleaned up on `init`), open trusted-developer sub-thread entry in bound groups, unified `specovo-bot` 4-command control plane (`status`, `card`, `init`, `start`), Linear-grade CardKit JSON 2.0 streaming reply cards with authentic `fold.ts` Markdown AST zoom (`[ Gist | Points | Brief | Full ]`), CardKit 2.0 wire-format validation, and Linear-grade single in-place thread progress cards.

## Concepts & State

- **Clean 3-Scope Feishu Routing**:
  1. **Bot DM (`p2p`)**: Reserved strictly for one-time `/claim <token>` (when `globalAdmins` is empty) and **`Global Admin`s** (`feishu.jsonc` `globalAdmins`, persistent session under `SPECOVO_HOME/durable/dm/<base64url(openId)>/`) managing `Global Config Card` and global multi-project status. Non-`Global Admin` DMs receive a concise pointer to mention `@<actual-bot-name>` in their project group without creating a DM durable session.
  2. **Unbound Group**: Live Feishu chat check (`im.v1.chat.get` `owner_id` + `chat_managers`) authorizes **Group `Maintainer`s** (Group Owner / Group Admins) to initialize the project via `specovo-bot init <project> [--repo <git-url>]`; non-`Maintainer`s receive a concise notice without exposing `init`.
  3. **Bound Group**: All group members (`Maintainer` and `Member`) are trusted developers with equal `@<actual-bot-name>` sub-thread access (zero `initialized: false` pre-init block).

## MODIFIED Requirements

### Unified Natural-Language Bot Interaction (Zero Rigid Commands Beyond `/claim`), Private `specovo-bot` Control Plane, Unified CardKit 2.0 Streaming Replies & Persistent DM Sessions

All operations in bound project groups MUST enter via bot-mention sub-threads (`thread_id`), opening a dedicated sub-thread on main-group mentions, routing subsequent in-thread replies automatically without re-mentioning (including across daemon restarts and server migrations by re-hydrating both `thread_<rootMessageId>` / `<rootMessageId>` aliases from persisted `projects/<project>/durable/` and `SPECOVO_HOME/durable/unbound/` directories on disk), and ignoring unmentioned main-group chatter. Outside one-time `/claim <token>`, all interaction runs in natural language through `Orchestrator` delivering replies via CardKit JSON 2.0 `StreamingReplyCardSession` (with zero host-path disclosure) and invoking the internal-only `specovo-bot` CLI over its `0600` per-turn HMAC-signed Unix socket:

- **Private Internal `specovo-bot` Subcommands (4 Flat Orthogonal Commands)**:
  1. `specovo-bot status [--project <project>] [--workflow <slug>]`: Read-only non-secret overview. In a bound group, auto-scopes to the current project. In `Global Admin` DM, omitting `--project` returns global defaults plus all registered projects; passing `--project <project>` scopes to that project.
  2. `specovo-bot card <config | dashboard | approval> [...]`:
     - `specovo-bot card config`: In `Global Admin` DM, sends the **Global Config Card**. In a bound group, posts the **Project Config Card** directly inside the active sub-thread (`rootMessageId`) so main group chat is never cluttered.
     - `specovo-bot card dashboard [--project <project>]`: In a bound group, posts the Linear-grade **Project Workflows Dashboard Card** in-thread (and refreshes the pinned group Dashboard + `chat_tab` Board Doc); in `Global Admin` DM, requires `--project <project>`.
     - `specovo-bot card approval --phase <plan|acceptance> --file <json-path>`: Bound group workflow thread ONLY. Validates the structured TextFold review JSON (`TypeBox` schema: `title`, `goal`, `outOfScope?`, `removedOrBreaking?`, `items: [{ id, tier: "yellow" | "green", takeaway, key, full, screenshots? }]`), publishes/updates the single-page multi-level folded **Review Cloud Doc** (uploading any `projects/<project>/artifacts/<slug>/` screenshots), auto-supersedes any prior unapproved Approval Card in that thread, and posts a new Linear-grade TextFold-zoomable **Approval Card** at the bottom of the current group thread.
  3. `specovo-bot init <project> [--repo <git-url>]`: Unbound group ONLY + **Group `Maintainer` (`owner_id` / `chat_managers`) ONLY** (queried live via Feishu chat OpenAPI). Runs pure `git init` or `git clone <git-url>` inside `reposDir`, writes `projects/<project>/project.jsonc` and the default `projects/<project>/MEMORY.md` template (allowing the agent to immediately `edit`/`write` `MEMORY.md` with any team habits stated before or during `init`), syncs roles, pins the initial Dashboard Card, creates and mounts the top `chat_tab` **Project Board Cloud Doc**, migrates any unbound thread durable session(s) for that chat from `SPECOVO_HOME/durable/unbound/<base64url(chatId:threadId)>/` into `projects/<project>/durable/<base64url(threadId)>/` before cleaning up `durable/unbound/`, finishes the streaming card cleanly, and continues directly in-thread.
  4. `specovo-bot start <workflow-slug> [--base <ref>]`: Bound group ONLY (when the thread has no active workflow yet); requires semantic ASCII `kebab-case` `<workflow-slug>` (`^[a-z0-9][a-z0-9-]{1,47}$`) and optional `--base <ref>` (branch, tag, or commit SHA; omitted = current `HEAD`). Provisions the flattened single Git worktree `projects/<project>/worktrees/<workflow-slug>/` (plus `projects/<project>/artifacts/<workflow-slug>/`) and `state/<workflow-slug>.jsonc`, promoting the running thread in-place.

- **`Global Admin`-Only DM Sessions**:
  - Only `feishu.jsonc` `globalAdmins` open persistent DM `pi-durable` sessions under `SPECOVO_HOME/durable/dm/<base64url(senderId)>/` (subject to `workflow.idleTimeoutMinutes` true-idle eviction). Non-`Global Admin` users messaging the Bot in DM (outside valid initial `/claim <token>`) receive a concise reply directing them to mention `@<actual-bot-name>` inside their project group, creating zero DM session files.

- **Scenario: Non-admin DM receives concise redirect while Group Owner initializes an unbound group**
  - **WHEN** a regular developer DMs `"hi"` to the Bot, and in a new unbound group `oc_proj` the Group Owner (not a `Global Admin`) mentions `@SpecOvO` asking to initialize `demo-app`
  - **THEN** the DM receives a concise redirect without creating `durable/dm/` files, while in `oc_proj` live Feishu role check authorizes the Group Owner to run `specovo-bot init demo-app`, pins the Dashboard Card, mounts the `chat_tab` Board Doc, and cleans up `durable/unbound/`.
- **Scenario: `specovo-bot card config` in a bound group posts inside the sub-thread**
  - **WHEN** a developer mentions `@SpecOvO 打开项目配置` in a bound group
  - **THEN** `Orchestrator` runs `specovo-bot card config` and the Linear-grade Project Config Card is posted as a reply inside that `@SpecOvO` sub-thread rather than polluting the main group timeline.

### Streaming Reply Cards with Authentic TextFold Multi-Level AST Zoom
Replaces: ### Streaming Reply Cards with Auto-Collapsing Status & Conclusion-First Folding

Interactive `Orchestrator` turns MUST render as Linear-grade Feishu CardKit JSON 2.0 (`"schema": "2.0"`) streaming cards (`streaming_mode: true`) with a compact subtle thinking/tool step header that auto-collapses when streaming finishes, paired with **authentic TextFold Markdown AST folding** (ported from `textfold` `fold.ts` — zero paragraph-1 brute-force truncation into `"More details"` boxes and zero secondary LLM call):
- System instructions guide `Orchestrator` to write foldable Markdown (1-sentence answer lead, standalone 1st point sentence on every paragraph and list item, short `#` headings on multi-section replies).
- Upon turn completion:
  - **Short or non-foldable replies** (`!worthFolding`: `< 80` weighted reading words or folding hides `< 25%` of reading effort) render at `Full` as clean unadorned Markdown with **zero fold buttons or extra panels**.
  - **Long foldable replies** (`worthFolding === true`) render with a clean Linear-style bottom zoom bar (`[ Gist ] [ Points ] [ Brief ] [ Full ]`, defaulting to `Brief` or `Full` without cutting mid-sentence or losing headings/tables/short code blocks) whose `card.action.trigger` callback switches the displayed zoom level in-place deterministically via `fold(fullMarkdown, level)`.

- **Scenario: Short reply stays clean at `Full`; long structured reply zooms across `Gist / Points / Brief / Full` in-place**
  - **WHEN** `Orchestrator` sends a 30-word confirmation reply vs. a 260-word multi-section architectural explanation, and a user clicks `[ Points ]` then `[ Full ]` on the long card
  - **THEN** the 30-word card renders plain Markdown with zero fold chrome, while the 260-word card exposes the zoom bar and switches in-place between every paragraph/item's first sentence (`Points`) and full text (`Full`) without calling an LLM or wrapping paragraphs 2..N in a `"More details"` box.

### Single In-Place Live Progress Card, Silent Heartbeat & Action Controls

Redesign the single in-place `ThreadProgressCard` to Linear-grade CardKit 2.0 visual craft (`interactive_container` rounded status header, `text_tag` stage badge, crisp `notation` elapsed-time heartbeat ~30s, collapsible `tasks.md` checklist read from `projects/<project>/worktrees/<slug>/spec/changes/<slug>/tasks.md`, requester/`Maintainer` `[ Abandon & Close ]`, `Maintainer` `[ Retry ]`, and clean `Merged` archive state; since Approval Cards now post directly inside the group thread, replace DM-only reminder clutter with clean in-thread status).

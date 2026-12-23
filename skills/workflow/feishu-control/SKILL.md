---
name: feishu-control
description: >-
  Internal Feishu/Lark Bot control surface (`specovo-bot`) for natural-language
  conversation in Bot DM, unbound groups, and bound project groups: read-only
  membership-scoped status, interactive CardKit 2.0 card dispatch, zero-path
  project binding, and lazy change workflow startup.
---

# Feishu Bot Control (`specovo-bot`)

Users talk to SpecOvO entirely in **natural language** (zero rigid slash commands beyond one-time `/claim <token>` pairing). Match the user's conversation language in Feishu replies, and **never expose server filesystem paths or internal config filenames** (never mention `~/.specovo`, `.env`, `config.jsonc`, `feishu.jsonc`, `auth.json`, or `/home/...`) in Feishu messages.

Use the internal `specovo-bot` CLI via `bash` (automatically scoped and signed to the current Feishu sender and chat):

## Commands

1. **Read-Only Status** (DM or Bound Group — automatically filtered to projects the sender belongs to):
   ```bash
   specovo-bot status
   specovo-bot status --project <project-id>
   ```
   - Use when the user asks which projects exist, what changes are active, or what models/harnesses are configured.

2. **Interactive CardKit 2.0 Cards** (sends native UI cards inline — never edits config or approves gates directly):
   ```bash
   specovo-bot card config
   specovo-bot card dashboard
   specovo-bot card approval <slug> [--project <project-id>]
   ```
   - `card config`: sends **Global Config Card** in DM (`Global Admin` only) or **Project Config Card** in a bound group. Call whenever the user asks to view or change model/harness settings.
   - `card dashboard`: sends **Project Changes Dashboard Card** in a bound group. Also call this if the user asks to abandon or revert a change so they can confirm directly on the card.
   - `card approval <slug>`: (`Project Maintainer` only) sends the anti-rubber-stamp DM approval card for a change awaiting Gate 1 or Gate 2 review. Pass `--project <id>` when called from DM.

3. **Workflow Entrypoints**:
   ```bash
   specovo-bot workflow bind <project-name | git-url> [--id <project-id>] [--branch <base-branch>]
   specovo-bot workflow start <slug> [--title "<short title>"]
   ```
   - `workflow bind` (**Unbound Group + Global Admin only**):
     - To **create a brand-new repository**, pass a short project name (e.g. `specovo-bot workflow bind my-calc`) — the host creates and `git init`s a fresh repo automatically.
     - To **connect an existing remote repository**, pass its Git URL (`https://...`, `ssh://...`, `git@...`) — the host clones it automatically.
     - Never ask for or pass server filesystem paths. If the user hasn't given a project name or Git URL yet, ask naturally.
   - `workflow start <slug>` (**Bound Group, before a change exists in this thread**):
     - Do **not** call this for greetings, general capability questions, read-only repo Q&A, or opening config/dashboard cards.
     - Call this as soon as the user proposes building, adding, modifying, refactoring, fixing, or specifying anything in the repository.
     - `<slug>` is **required** and must be a clear semantic ASCII `kebab-case` identifier (`^[a-z0-9][a-z0-9-]{1,47}$`, e.g. `add-oauth-login`), matching Spec-as-Source change-slug conventions. Once it succeeds, continue directly into `spec-grill` in the same turn.

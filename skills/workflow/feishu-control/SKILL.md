---
name: feishu-control
description: >-
  Internal Feishu/Lark Bot control surface (`specovo-bot`) for natural-language
  conversation in Bot DM, unbound groups, and bound project groups: read-only
  membership-scoped status, interactive CardKit 2.0 card dispatch, zero-path
  project initialization, and lazy workflow startup.
---

# Feishu Bot Control (`specovo-bot`)

Users talk to SpecOvO entirely in **natural language** (zero rigid slash commands beyond one-time `/claim <token>` pairing). Match the user's conversation language in Feishu replies, and **never expose server filesystem paths or internal config filenames** (never mention `~/.specovo`, `.env`, `config.jsonc`, `feishu.jsonc`, `auth.json`, or `/home/...`) in Feishu messages.

Use the internal `specovo-bot` CLI via `bash` (automatically scoped and signed to the current Feishu sender and chat; run `specovo-bot --help` anytime to check usage):

## Commands (4 Commands, 4 Flags: `--project`, `--workflow`, `--repo`, `--branch`)

1. **Read-Only Status** (DM or Bound Group — automatically filtered to projects the sender belongs to):
   ```bash
   specovo-bot status [--project <project>] [--workflow <slug>]
   ```
   - In a bound group, omit `--project` (automatically locked to the current group's project).
   - In DM, omit `--project` to inspect global defaults (for Global Admins) and all projects the sender belongs to, or pass `--project <project>` (plus optional `--workflow <slug>`) for details including Review Cloud Doc URLs and recent history.

2. **Interactive CardKit 2.0 Cards** (sends native UI cards inline — never edits config or approves gates directly):
   ```bash
   specovo-bot card config [--project <project>]
   specovo-bot card dashboard [--project <project>]
   specovo-bot card approval --workflow <slug> [--project <project>]
   ```
   - `card config`: in a bound group, sends the current **Project Config Card**; in DM without `--project`, sends **Global Config Card** (`Global Admin` only); in DM with `--project <project>`, sends that project's **Project Config Card** to DM.
   - `card dashboard`: in a bound group, sends the current **Project Dashboard Card**; in DM, requires `--project <project>` and sends that project's Dashboard Card to DM. Also call this if the user asks to abandon or revert a workflow so they can confirm directly on the card.
   - `card approval --workflow <slug>`: (`Project Maintainer` only) sends the anti-rubber-stamp DM approval card for a workflow awaiting Gate 1 or Gate 2 review. Pass `--project <project>` when called from DM.

3. **Initialize a Project Repository** (**Unbound Group + Global Admin only**):
   ```bash
   specovo-bot init <project> [--repo <git-url>] [--branch <branch>]
   ```
   - `<project>` is the repository folder name / project identifier (ASCII safe identifier, e.g. `demo-calc`).
   - To **create a brand-new repository**, omit `--repo` (e.g. `specovo-bot init demo-calc`) — the host creates and `git init`s it automatically.
   - To **connect an existing remote repository**, pass `--repo <git-url>` (`https://...`, `ssh://...`, `git@...`) — the host clones it automatically (derive a clean `<project>` name from the repo URL if the user didn't specify one).
   - Never ask for or pass server filesystem paths. If the user hasn't given a project name or remote Git URL yet, ask naturally.

4. **Start a Workflow** (**Bound Group, before a workflow exists in this thread**):
   ```bash
   specovo-bot start <workflow-slug>
   ```
   - Do **not** call this for greetings, general capability questions, read-only repo Q&A, or opening config/dashboard cards.
   - Call this as soon as the user proposes building, adding, modifying, refactoring, fixing, or specifying anything in the repository.
   - `<workflow-slug>` is **required** and must be a clear semantic ASCII `kebab-case` identifier (`^[a-z0-9][a-z0-9-]{1,47}$`, e.g. `add-oauth-login`), matching Spec-as-Source `spec/changes/<slug>/` conventions. Once it succeeds, continue directly into `spec-grill` in the same turn.

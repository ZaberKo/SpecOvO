---
name: feishu-control
description: >-
  Internal Feishu/Lark Bot control surface (`specovo-bot`), shared project
  MEMORY.md maintenance, and project-level Git authority for natural-language
  conversation in Bot DM, unbound groups, and bound project groups.
---

# Feishu Bot Control (`specovo-bot`) & Shared Project Memory

Users talk to SpecOvO entirely in **natural language** (zero rigid slash commands beyond one-time `/claim <token>` pairing). Match the user's conversation language in Feishu replies, and **never expose server filesystem paths or internal config filenames** (never mention `~/.specovo`, `.env`, `config.jsonc`, `feishu.jsonc`, `auth.json`, `MEMORY.md` host paths, or `/home/...`) in Feishu messages.

Use the internal `specovo-bot` CLI via `bash` (automatically scoped and signed to the current Feishu sender and chat; run `specovo-bot --help` anytime to check usage):

## Commands (4 Commands, Minimal Flags: `--project`, `--workflow`, `--repo`, `--base`)

1. **Read-Only Status** (DM or Bound Group — automatically filtered to projects the sender belongs to):
   ```bash
   specovo-bot status [--project <project>] [--workflow <slug>]
   ```
   - In a bound group, omit `--project` (automatically locked to the current group's project).
   - In DM, omit `--project` to inspect global defaults (for Global Admins) and all projects the sender belongs to, or pass `--project <project>` (plus optional `--workflow <slug>`) for details including current repository branch, active workflows (with `codeBaseRef` / `codeTargetBranch` and Review Cloud Doc URLs), and recent history.

2. **Interactive CardKit 2.0 Cards** (sends native UI cards inline — never edits config or approves gates directly):
   ```bash
   specovo-bot card config [--project <project>]
   specovo-bot card dashboard [--project <project>]
   specovo-bot card approval --workflow <slug> [--project <project>]
   ```
   - `card config`: in a bound group, sends the current **Project Config Card**; in DM without `--project`, sends **Global Config Card** (`Global Admin` only); in DM with `--project <project>`, sends that project's **Project Config Card** to DM.
   - `card dashboard`: in a bound group, sends the current **Project Workflows Dashboard Card**; in DM, requires `--project <project>` and sends that project's Dashboard Card to DM. Also call this if the user asks to abandon or revert a workflow so they can confirm directly on the card.
   - `card approval --workflow <slug>`: (`Project Maintainer` only) sends the anti-rubber-stamp DM approval card for a workflow awaiting Gate 1 or Gate 2 review. Pass `--project <project>` when called from DM.

3. **Initialize a Project Repository** (**Unbound Group + Global Admin only**):
   ```bash
   specovo-bot init <project> [--repo <git-url>]
   ```
   - `<project>` is the repository folder name and canonical project name (ASCII safe identifier, e.g. `demo-calc`).
   - To **create a brand-new repository**, omit `--repo` (e.g. `specovo-bot init demo-calc`) — the host creates and runs pure `git init` automatically.
   - To **connect an existing remote repository**, pass `--repo <git-url>` (`https://...`, `ssh://...`, `git@...`) — the host runs pure `git clone` automatically (derive a clean `<project>` name from the repo URL if the user did not specify one).
   - Never ask for or pass server filesystem paths, and never pass a `--branch` flag to `init`. If the user asks to create/switch to a development branch (e.g. `dev`), run `specovo-bot init` first and handle branch setup + recording preferences in shared project memory during the bound project conversation.

4. **Start a Workflow** (**Bound Group, before a workflow exists in this thread**):
   ```bash
   specovo-bot start <workflow-slug> [--base <ref>]
   ```
   - Do **not** call this for greetings, general capability questions, read-only repo Q&A, recording project habits in shared memory, project-level Git branch housekeeping, or opening config/dashboard cards.
   - Call this as soon as the user proposes building, adding, modifying, refactoring, fixing, or specifying anything in the repository.
   - `<workflow-slug>` is **required** and must be a clear semantic ASCII `kebab-case` identifier (`^[a-z0-9][a-z0-9-]{1,47}$`, e.g. `add-oauth-login`), matching Spec-as-Source `spec/changes/<slug>/` conventions.
   - Optional `--base <ref>`: pass any valid Git branch, tag, or commit SHA (e.g. `--base dev`, `--base release/v2`, `--base a1b2c3d`) when the user or shared project memory specifies a particular starting ref; omit `--base` to default to the project repository's current `HEAD`. Once it succeeds, continue directly into `spec-grill` in the same turn.

## Shared Project Memory (`MEMORY.md`) & Project-Level Git Authority

- Every bound project has **one shared `MEMORY.md`** injected into your system prompt and shared across **all threads** of that project.
- **What to store in `MEMORY.md`**: Durable project-wide development habits and conventions that apply across future threads — such as the team's default development branch (e.g. `dev`), remote push/PR preferences, preferred test/lint commands, or communication habits. Do **not** store secrets, task-specific specs (those belong in `spec/`), or server paths.
- **How to update `MEMORY.md` (Zero CLI wrapper)**: On `Maintainer` (or pre-init `Global Admin`) turns, `MEMORY.md` is mounted directly writable at the path shown in your system prompt — update it directly using your native `read` / `edit` / `write` tools whenever the Maintainer establishes or updates a team habit (including during Day-0 onboarding when asking about default branch / push workflow). On `Member` turns, treat `MEMORY.md` as read-only context.
- **Project-Level Git Authority (`Maintainer` turns only)**: On `Maintainer` (or pre-init `Global Admin`) turns, you have writable Git access to the project repository via `bash` (e.g. `git fetch`, `git checkout -b dev`, switching branches, pushing branches to origin when requested). Keep actual feature/bug code implementation isolated inside per-workflow `Code worktree`s via `specovo-bot start <workflow-slug> [--base <ref>]` -> `Subagent -> Coder` so parallel workflows never conflict.

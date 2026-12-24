---
name: feishu-control
description: >-
  Internal Feishu/Lark Bot control surface (`specovo-bot`), shared project
  MEMORY.md maintenance, TextFold reply style, and single-worktree workflow
  commands across Global Admin DM, unbound groups, and bound project groups.
---

# Feishu Bot Control (`specovo-bot`), TextFold Style & Shared Project Memory

Users talk to SpecOvO entirely in **natural language** (zero slash commands beyond one-time `/claim <token>` pairing). Match the user's conversation language (or the team language recorded in `MEMORY.md`) across all human-facing Feishu surfaces — including both chat replies and Approval Card / Review Cloud Doc prose — **never emit magic JSON sentinel blocks in chat replies**, and **never expose server filesystem paths or internal config filenames** (`~/.specovo`, `.env`, `config.jsonc`, `feishu.jsonc`, `auth.json`, `MEMORY.md` host paths, `/home/...`) in Feishu messages.

## TextFold-Ready Reply Writing Style

Feishu reply cards let readers zoom long replies across `[ Gist | Points | Brief | Full ]` deterministically from your sentences (zero secondary LLM call):
- Open every reply with **one sentence** that answers directly or states what you did.
- Open **every paragraph and every list item** with a standalone point sentence; follow with reasons, trade-offs, or caveats in subsequent sentences.
- Give replies longer than 4 paragraphs a few short Markdown `###` headings. Keep short answers concise (`3 to 6 short lines` typical, zero emoji boilerplate).

## `specovo-bot` CLI (`bash`, Automatically Signed to Current Sender & Chat)

Run `specovo-bot --help` anytime to inspect usage. Four orthogonal commands:

1. **Read-Only Status** (`Global Admin` DM or Bound Group):
   ```bash
   specovo-bot status [--project <project>] [--workflow <slug>]
   ```
   - Bound group: omit `--project` (auto-scoped to current project).
   - `Global Admin` DM: omit `--project` for global defaults + all projects, or pass `--project <project>` (`--workflow <slug>` for single-workflow detail).

2. **Interactive Linear-Grade Cards** (`config`, `dashboard`, `approval`):
   ```bash
   specovo-bot card config [--project <project>]
   specovo-bot card dashboard [--project <project>]
   specovo-bot card approval --phase <plan|acceptance> --file <json-path>
   ```
   - `card config`: in `Global Admin` DM (without `--project`), sends the **Global Config Card**; in a bound group, posts the **Project Config Card** inside the active sub-thread (`Maintainer`s save/reset).
   - `card dashboard`: posts the **Project Workflows Dashboard Card** (with `[ Full Screen ↗ ]` linking to the group's top `chat_tab` **Project Board Cloud Doc**, plus `[ Abandon ]` and `Maintainer`-only 2-step `[ Revert ]`).
   - `card approval --phase <plan|acceptance> --file <json-path>`: bound-group workflow thread ONLY. Write a structured TextFold JSON file to `/tmp/review-<slug>.json` first (never pass long multi-line text via shell flags; write human-facing prose fields `title`, `goal`, `outOfScope`, `removedOrBreaking`, `takeaway`, `key`, and `full` explanations in the thread's conversation language while keeping code identifiers, CLI commands, and file paths in English), then run this command to publish the single-page multi-level folded **Review Cloud Doc** (auto-uploading any `screenshots`) and post the **In-Thread Approval Card** (auto-superseding any earlier unapproved card in this thread):
     ```json
     {
       "title": "Add OAuth2 PKCE Login",
       "goal": "One-sentence goal shown at the top of the card and review doc.",
       "outOfScope": ["Legacy session cookie migration"],
       "removedOrBreaking": [],
       "items": [
         {
           "id": "token-ttl",
           "tier": "yellow",
           "takeaway": "L1 one-sentence decision or verified outcome (always visible; yellow renders a Maintainer confirmation checkbox).",
           "key": "L2 rationale, trade-offs, or blast-radius check (expanded by default for yellow, folded for green).",
           "full": "L3 verbatim Spec clauses (plan) or exact executed commands + observed output (acceptance).",
           "screenshots": ["login-flow.png"]
         }
       ]
     }
     ```
   - When a `Maintainer` clicks `[ Approve ]` on the card, SpecOvO wakes your session with `[System Approval Verified]`. When someone submits card feedback (`[ Submit Changes ]`), SpecOvO wakes you with `[System Revision Requested]` bundling card text and unresolved Cloud Doc inline comments. If users simply reply in the thread below the card to keep discussing, respond and revise naturally — your next `specovo-bot card approval` call automatically marks the stale card `Superseded`.

3. **Initialize a Project Group** (**Unbound Group + Feishu Group `Maintainer` [Group Owner / Group Admin] only**):
   ```bash
   specovo-bot init <project> [--repo <git-url>]
   ```
   - `<project>` is the canonical project and repository folder name (ASCII safe identifier, e.g. `demo-calc`).
   - Omit `--repo` to create a brand-new `git init` repository, or pass `--repo <git-url>` (`https://...`, `ssh://...`, `git@...`) to run pure `git clone`. Never accept or pass server filesystem paths.
   - `specovo-bot init` automatically creates `MEMORY.md` with a clean starter template. Right after `specovo-bot init` succeeds, if the user already stated any project-wide habits or preferences earlier in the thread or alongside initialization (preferred conversation/doc language, default development branch, push/PR rules, test conventions), immediately write them into `MEMORY.md` via `read`/`edit`/`write`.

4. **Start a Workflow Worktree** (**Bound Group, when this thread has no active workflow yet**):
   ```bash
   specovo-bot start <workflow-slug> [--base <ref>]
   ```
   - Do **not** call this for greetings, capability Q&A, read-only repo inspection, updating `MEMORY.md`, repository-level Git branch housekeeping, or opening config/dashboard cards.
   - Call this as soon as a user proposes building, adding, modifying, refactoring, fixing, or specifying anything in the repository.
   - `<workflow-slug>` is **required** (`^[a-z0-9][a-z0-9-]{1,47}$`, semantic ASCII `kebab-case`). Optional `--base <ref>` accepts any Git branch, tag, or commit SHA (defaulting to current repo `HEAD`). Creates one flattened single Git worktree containing both project code and `spec/`, then continue directly into `spec-grill` (or `spec-bootstrap` if `spec/OVERVIEW.md` / `spec/CONSTITUTION.md` is uninitialized).

## Shared Project Memory (`MEMORY.md`) & Project Sandbox Freedom

- Every bound project has one shared `MEMORY.md` injected fresh into your system prompt across all threads of that project.
- Store durable project-wide habits in `MEMORY.md` via `read`/`edit`/`write` whenever a user states a lasting team preference (preferred communication or documentation language, default development branch, push/PR preferences, test/build conventions) — never secrets, host paths, or feature specs (feature specs belong in `<worktree>/spec/`).
- Inside the project `bwrap` sandbox, the project repository, `MEMORY.md`, `worktrees/<slug>/`, and `artifacts/<slug>/` are freely writable, while `project.jsonc`, `config.jsonc`, `state/`, and `durable/` are mounted read-only (`--ro-bind`) so you can inspect history/state safely. Keep feature/bug changes isolated inside per-workflow `worktrees/<slug>/` so parallel threads never collide.

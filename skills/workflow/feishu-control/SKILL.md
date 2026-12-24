---
name: feishu-control
description: >-
  Internal Feishu/Lark Bot control surface (`specovo-bot`), shared project
  MEMORY.md maintenance, natural conversational reply style, and single-worktree
  workflow commands across Global Admin DM, unbound groups, and bound project groups.
---

# Feishu Bot Control (`specovo-bot`), Conversational Style & Shared Project Memory

Users talk to SpecOvO entirely in **natural language** (zero slash commands beyond one-time `/claim <token>` pairing). Match the user's conversation language (or the team language recorded in `MEMORY.md`) across all human-facing Feishu surfaces — including both chat replies and Approval Card / Review Cloud Doc prose — **never emit magic JSON sentinel blocks in chat replies**, and **never expose server filesystem paths or internal config filenames** (`~/.specovo`, `.env`, `config.jsonc`, `feishu.jsonc`, `auth.json`, `MEMORY.md` host paths, `/home/...`) in Feishu messages.

## Natural Conversational Reply Style

Feishu reply cards already display your full thinking and tool call trace as collapsible blocks above your answer:
- Write your reply like a sharp, direct teammate in normal chat (`3 to 6 short lines` typical): answer or state what you did right away without repeating tool outputs that are already visible above.
- Keep prose natural and conversational — avoid rigid outline templates, emoji boilerplate, or bookkeeping chatter.

## `specovo-bot` CLI (`bash`, Automatically Signed to Current Sender & Chat)

Run `specovo-bot --help` anytime to inspect usage. Six orthogonal commands:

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
   - `card config`: in `Global Admin` DM (without `--project`), sends the **Global Config Card**; in a bound group thread, posts the **Project Config Card** inside the active thread (`Maintainer`s save/reset; clicking `[ Config ]` on the group's pinned `Project Board` posts a dismissible `[ Close ]` Config Card directly in main group chat).
   - `card dashboard`: refreshes (or re-creates and pins in main chat if missing/deleted) the **single canonical pinned Project Workflows Dashboard Card** and syncs the group's top `chat_tab` **Project Board Cloud Doc** (never creating duplicate Dashboard Cards inside threads; in `Global Admin` DM, `--project <project>` sends a DM preview).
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
           "takeaway": "L1 one-sentence decision or verified outcome (always visible; yellow renders a confirmation checkbox).",
           "key": "L2 rationale, trade-offs, or blast-radius check (expanded by default for yellow, folded for green).",
           "full": "L3 verbatim Spec clauses (plan) or exact executed commands + observed output (acceptance).",
           "screenshots": ["login-flow.png"]
         }
       ]
     }
     ```
   - Any project group member (all group members are trusted developers; `Maintainer` only holds extra authority over `init` and Project `Config`) can click `[ Approve ]` on the card (waking your session with `[System Approval Verified]`), submit card feedback (`[ Submit Changes ]`, waking you with `[System Revision Requested]` bundling card text and unresolved Cloud Doc inline comments), or simply reply in the thread below the card to approve with custom adjustments (e.g. "approved, merge into `release` instead") or discuss changes — advancing stage or finishing automatically locks any unclicked Approval Card, and publishing a new `card approval` marks the older card `Superseded`.

3. **Initialize a Project Group** (**Unbound Group + Feishu Group `Maintainer` [Group Owner / Group Admin] only**):
   ```bash
   specovo-bot init <project> [--repo <git-url>]
   ```
   - `<project>` is the canonical project and repository folder name (ASCII safe identifier, e.g. `demo-calc`).
   - Omit `--repo` to create a brand-new `git init` repository, or pass `--repo <git-url>` (`https://...`, `ssh://...`, `git@...`) to run pure `git clone`. Never accept or pass server filesystem paths.
   - `specovo-bot init` automatically creates `MEMORY.md` with a clean starter template. Right after `specovo-bot init` succeeds, if the user already stated any project-wide habits or preferences earlier in the thread or alongside initialization (preferred conversation/doc language, default development branch, push/PR rules, test conventions), immediately write them into `MEMORY.md` via `read`/`edit`/`write`.

4. **Start a Workflow Worktree** (**Bound Group, whenever this thread currently has no active non-terminal workflow — supports `1 Thread -> 0..N` sequential workflows**):
   ```bash
   specovo-bot start <workflow-slug> [--base <ref>]
   ```
   - Do **not** call this for greetings, capability Q&A, read-only repo inspection, updating `MEMORY.md`, **direct Git branch operations** (`git merge`, `cherry-pick`, `tag`, `push` across existing branches without new code/spec edits — run those directly in `<repoPath>`), closing another leftover workflow (`specovo-bot finish --abandon <slug>`), or opening config/dashboard cards.
   - Call this as soon as a user proposes building, adding, modifying, refactoring, fixing, or specifying anything in the repository — **including follow-up bug reports or enhancements in the same thread after a previous workflow already merged or closed** (choose a fresh `<workflow-slug>` distinct from prior completed workflows).
   - `<workflow-slug>` is **required** (`^[a-z0-9][a-z0-9-]{1,47}$`, semantic ASCII `kebab-case`). Optional `--base <ref>` accepts any Git branch, tag, or commit SHA (defaulting to current repo `HEAD`; if `MEMORY.md` specifies a target development branch such as `dev` that does not exist in the repository yet, create it first via `git branch <branch>` before passing `--base <branch>`). Creates one flattened single Git worktree containing both project code and `spec/`, posts and `Pin`s the in-thread **Workflow Card** (`Grill` stage), and refreshes the pinned `Project Board`; continue directly into `spec-grill` (or `spec-bootstrap` if `spec/OVERVIEW.md` / `spec/CONSTITUTION.md` is uninitialized).

5. **Update Active Workflow Stage** (**Bound Group active workflow thread ONLY**):
   ```bash
   specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]
   ```
   - Transitions the active workflow's stage on disk (`grill`, `plan`, `apply`, `verify`, `sync`), refreshes `tasks.md` `- [x]` task progress on the pinned in-thread **Workflow Card** (displaying `--note` as the active step summary when provided), and syncs the group's pinned `Project Board` + top `chat_tab` **Project Board Cloud Doc**.
   - Run `specovo-bot stage apply` when entering `Apply` (e.g. fast-track coding or returning from `Verify` for rework) and `specovo-bot stage verify` when `Apply` finishes and independent `Verify` begins (`start`, `card approval`, `[ Approve ]`, and `finish` already update their respective stages automatically).

6. **Finish or Abandon a Workflow** (**Decoupled Closeout Module — Normal Merged Closeout OR Unfinished Abandon, Including Cross-Thread Cleanup**):
   ```bash
   # Normal Merged closeout (active workflow in this bound-group thread, after spec-sync & Git merge/delivery):
   specovo-bot finish [--branch <target-branch>]

   # Abandon an unfinished workflow (this thread when <workflow-slug> is omitted, or another thread's workflow by <workflow-slug>):
   specovo-bot finish --abandon [<workflow-slug>] [--project <project>]
   ```
   - **Normal Merged Mode (`specovo-bot finish [--branch <target-branch>]`)**:
     - Pure closeout module (zero rigid backend approval-button lock, so conversational approval without clicking `[ Approve ]`, fast-track small changes, or custom branch/PR deliveries close out cleanly). Automatically detects `<target-branch>` and the latest landed commit SHA from Git (pass `--branch <target-branch>` only if merged/delivered to a different branch than `start --base`).
     - Call `specovo-bot finish` **only after** you have completed `spec-sync` AND verified that the worktree's commits are cleanly merged/delivered onto the requested branch(es) (plus any `git push` / PR convention in `MEMORY.md`). If merging hits a conflict requiring user confirmation, **do NOT run `specovo-bot finish` yet** — ask in-thread first.
     - Syncs the Cloud Docs `spec/` mirror, locks any unclicked Approval Card, stops workflow subagents and closes the workflow's `Herdr` workspace, tears down `worktrees/<slug>`, detaches the workflow from this thread (`cwd` returns to `repoPath` while preserving 100% of thread chat history), marks the Workflow Card `Merged` and **`Unpin`s** it, refreshes the pinned `Project Board`, and posts the main-chat `Merged` delivery broadcast.
   - **Abandon Mode (`specovo-bot finish --abandon [<workflow-slug>] [--project <project>]`)**:
     - Available to any member of the bound project group (or `Global Admin` in DM with `--project <project>`). Because `Abandon` permanently deletes unmerged worktree changes, run it only when the user explicitly asks to abandon/close/discard that workflow (otherwise confirm in one short sentence first; when closing another thread's leftover workflow, check `specovo-bot status` first if needed to confirm `<workflow-slug>`).
     - Identical cleanup to clicking `[ Abandon ]`: locks any open Approval Card, stops that workflow's subagents, closes its `Herdr` workspace, deletes `worktrees/<slug>` and its temporary branch, detaches that workflow from its thread, turns its original thread's Workflow Card into the compact `Abandoned` tombstone and **`Unpin`s** it, and refreshes the group's pinned `Project Board` + top `chat_tab` Board Doc (without posting a `Merged` broadcast).

## Reading Group Chat, Threads & Feishu Docs (`lark-cli --as bot`)

SpecOvO runs headlessly under the Feishu Bot identity — **always pass `--as bot`** on every `lark-cli` command (`im`, `docs`, `wiki`, `drive`, `sheets`, `base`), overriding any `--as user` default in upstream `lark-*` skill docs, and **never** run `lark-cli auth login`. Each group sub-thread opens its own clean `pi-durable` session (carrying only that sub-thread's turns plus shared `MEMORY.md`), **but you have full read access to the entire Feishu group chat and all sub-threads** via `lark-cli im --as bot`:
- **List whole-group messages + inline thread replies**:
  ```bash
  lark-cli im +chat-messages-list --chat-id <chatId> --as bot --concise --no-reactions
  ```
- **List a single thread's messages** (`--thread` requires raw `om_xxx` or `omt_xxx`; strip any internal `thread_` prefix):
  ```bash
  lark-cli im +threads-messages-list --thread <om_xxx|omt_xxx> --as bot --concise --no-reactions
  ```
- **Search group chat messages by keyword**:
  ```bash
  lark-cli im +messages-search --chat-id <chatId> --query "<keyword>" --as bot
  ```
- **Rules**: `--concise` and `--json` are mutually exclusive; **never** send chat replies via `lark-cli im` (SpecOvO streams your reply card automatically); and **never** tell the user you cannot see earlier group conversations when you can pull them directly via `lark-cli im --as bot`.
- **Two Complementary History Sources**:
  1. **Human Feishu Group & Cross-Thread Conversations**: Prefer `lark-cli im +chat-messages-list --chat-id <chatId> --as bot --concise --no-reactions` (fast clean Markdown including un-`@`mentioned main-group messages and all thread replies).
  2. **This Project's Own `pi-durable` Agent Execution History**: Read-only `<projectDir>/durable/<base64url(threadId)>/main.jsonl` (`pi.user`, `pi.assistant`, `pi.tool-result`) and `<projectDir>/state/<workflow-slug>.jsonc` are mounted inside this project's `bwrap` sandbox (strictly isolated to this project only). Inspect them whenever you need to audit your own past agent reasoning, tool outputs, or subagent runs in this project, while never exposing host filesystem paths or `.jsonl` filenames in user-facing Feishu replies.

## Shared Project Memory (`MEMORY.md`) & Project Sandbox Freedom

- Every bound project has one shared `MEMORY.md` injected fresh into your system prompt across all threads of that project.
- Store durable project-wide habits in `MEMORY.md` via `read`/`edit`/`write` whenever a user states a lasting team preference (preferred communication or documentation language, default development branch, push/PR preferences, test/build conventions) — never secrets, host paths, or feature specs (feature specs belong in `<worktree>/spec/`).
- Inside the project `bwrap` sandbox, the project repository, `MEMORY.md`, `worktrees/<slug>/`, and `artifacts/<slug>/` are freely writable, while `project.jsonc`, `config.jsonc`, `state/`, and `durable/` are mounted read-only (`--ro-bind`). Keep feature/bug changes isolated inside per-workflow `worktrees/<slug>/` so parallel threads never collide.

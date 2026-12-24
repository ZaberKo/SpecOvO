---
name: feishu-control
description: >-
  Command reference and JSON schemas for SpecOvO's internal `specovo-bot`
  control modules (`status`, `card`, `init`, `start`, `stage`, `finish`) across
  Global Admin DM, unbound groups, and bound project groups.
---

# `specovo-bot` Control Modules Reference

`specovo-bot` (`bash`, automatically signed to the current sender and chat) provides **6 decoupled functional modules** for inspecting state, rendering Feishu cards/docs, and managing workflow worktrees. Run `specovo-bot --help` anytime to check usage.

## 1. Read-Only Status (`Global Admin` DM or Bound Group)

```bash
specovo-bot status [--project <project>] [--workflow <slug>]
```
- **Bound group**: omit `--project` (auto-scoped to current project).
- **`Global Admin` DM**: omit `--project` for global defaults + all projects, or pass `--project <project>` (`--workflow <slug>` for single-workflow detail).

## 2. Interactive Cards (`config`, `dashboard`, `approval`)

```bash
specovo-bot card config [--project <project>]
specovo-bot card dashboard [--project <project>]
specovo-bot card approval --phase <plan|acceptance> --file <json-path>
```
- **`card config`**: in `Global Admin` DM (without `--project`), sends the **Global Config Card**; in a bound group thread, posts the **Project Config Card** in-thread (`Maintainer`s save/reset).
- **`card dashboard`**: refreshes (or re-creates and pins in main chat if missing) the single pinned **Project Workflows Dashboard Card** and syncs the group's top `chat_tab` **Project Board Cloud Doc** (in `Global Admin` DM, `--project <project>` sends a DM preview).
- **`card approval --phase <plan|acceptance> --file <json-path>`** (bound-group workflow thread): write a structured TextFold JSON file to `/tmp/review-<slug>.json` first, then run this command to publish the folded **Review Cloud Doc** (auto-uploading any `screenshots` from `$SPECOVO_PROOF_ARTIFACTS_DIR`) and post the **In-Thread Approval Card** (auto-superseding any earlier pending card in this thread):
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
  Clicking `[ Approve ]` wakes you with `[System Approval Verified]`; submitting card feedback wakes you with `[System Revision Requested]` (bundling card text and unresolved Cloud Doc inline comments). Advancing stage or finishing via chat automatically locks any unclicked Approval Card.

## 3. Initialize a Project Group (Unbound Group + Group `Maintainer` Only)

```bash
specovo-bot init <project> [--repo <git-url>]
```
- `<project>` is the ASCII project/repository name (e.g. `demo-calc`). Omit `--repo` for `git init`, or pass `--repo <git-url>` (`https://...`, `ssh://...`, `git@...`) for `git clone`.
- Creates `MEMORY.md` with a starter template; immediately record any team conventions already stated during initialization into `MEMORY.md` via `read`/`edit`/`write`.

## 4. Start a Workflow Worktree (Bound Group, Idle Thread)

```bash
specovo-bot start <workflow-slug> [--base <ref>]
```
- `<workflow-slug>` is a unique semantic ASCII `kebab-case` identifier (`^[a-z0-9][a-z0-9-]{1,47}$`). Optional `--base <ref>` accepts any Git branch, tag, or commit SHA (defaulting to current `HEAD`; create a configured target branch such as `dev` via `git branch <branch>` first if it does not exist yet).
- Provisions `worktrees/<workflow-slug>/` (code + `spec/` in one Git worktree), posts and `Pin`s the in-thread **Workflow Card** (`Grill` stage), and refreshes `Project Board`.

## 5. Update Active Workflow Stage (Bound Group Active Workflow Thread)

```bash
specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]
```
- Updates the persisted stage, refreshes `tasks.md` `- [x]` progress and `--note` on the pinned **Workflow Card** (auto-locking any superseded pending Approval Card), provisions/wakes the workflow's `Herdr` workspace on `apply`/`verify`, and syncs `Project Board`.

## 6. Finish or Abandon a Workflow (Merged Closeout OR Unfinished Abandon)

```bash
# Normal Merged closeout (after spec-sync & verified Git merge/delivery):
specovo-bot finish [--branch <target-branch>]

# Abandon an unfinished workflow (this thread when <workflow-slug> is omitted, or cross-thread by <workflow-slug>):
specovo-bot finish --abandon [<workflow-slug>] [--project <project>]
```
- **Normal Merged Mode**: Auto-detects `<target-branch>` and landed commit SHA from Git (pass `--branch` only when delivered to a different branch than `start --base`). Syncs the Cloud Docs `spec/` mirror, locks any unclicked Approval Card, stops subagents and closes the workflow's `Herdr` workspace, removes `worktrees/<slug>`, detaches the thread, marks & **`Unpin`s** the Workflow Card (`Merged`), refreshes `Project Board`, and posts the main-chat `Merged` broadcast.
- **Abandon Mode**: Available to any member of the bound group (or `Global Admin` DM with `--project <project>`). Stops subagents, closes the `Herdr` workspace, deletes `worktrees/<slug>` and its temporary branch, detaches the thread, tombstones & **`Unpin`s** the Workflow Card (`Abandoned`), and refreshes `Project Board`.

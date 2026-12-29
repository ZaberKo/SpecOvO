---
name: feishu-control
description: >-
  Command reference and point-first TextFold Markdown review format for
  SpecOvO's internal `specovo-bot` control modules (`status`, `card`, `init`,
  `start`, `stage`, `finish`) across Global Admin DM, unbound groups, and bound
  project groups.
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
specovo-bot card approval --phase <plan|acceptance> --file <md-path> [--workflow <slug>]
```
- **`card config`**: in `Global Admin` DM, sends the **Global Config Card** (or a project's **Project Config Card** when `--project <project>` is passed); in a bound group thread, posts the **Project Config Card** in-thread (`Maintainer`s save/reset; ordinary `Member`s view grayed-out `disabled: true` controls). Clicking `[ Config ]` on the pinned main-chat `Project Board` sends a per-user dismissible `[ Close ]` Feishu Ephemeral Card visible strictly to the clicking user.
- **`card dashboard`**: refreshes (or re-creates and pins in main chat if missing) the single pinned **Project Workflows Dashboard Card** and syncs the group's top `chat_tab` **Project Board Cloud Doc** (in `Global Admin` DM, `--project <project>` sends a DM preview).
- **`card approval --phase <plan|acceptance> --file <md-path> [--workflow <slug>]`** (bound-group workflow thread): write a **point-first TextFold Markdown** file (`# Replies that fold`) to `<artifactsDir>/review-<phase>.md` or `$SPECOVO_ARTIFACTS_DIR/review-<slug>.md` (using built-in `write` or `bash` into `projects/<project>/artifacts/` — **never** write it to `/tmp/...` in one `bash` call for a later command, because `bwrap` uses an ephemeral per-command `/tmp`), then run this command to upload any referenced local screenshots and post the **In-Thread Approval Card** (defaulting to `Points` with per-item click-to-unfold `.local-open` rounded cards and global `[ Points ] [ Brief ] [ Full ]` zoom, auto-superseding any earlier pending card in this thread, with zero separate Review Cloud Doc):
  ```markdown
  # Add OAuth2 PKCE Login

  Add PKCE S256 authorization code login with 30-minute rotating access tokens so browser clients sign in without static secrets.

  Out of scope: Legacy session cookie migration; enterprise SAML SSO
  Removed / Breaking: Retire legacy `/v1/login/password` endpoint
  Revision: Increased access token TTL from 15m to 30m per thread feedback

  1. Enforce S256 PKCE code challenges on every `/oauth/authorize` request. Plaintext `code_challenge_method=plain` lets intercepted authorization codes be replayed on mobile custom-scheme redirects. The callback rejects missing or non-S256 verifiers with HTTP 400 `invalid_grant` and records an audit counter.
  2. Rotate refresh tokens atomically with a 30-minute access token TTL. Short-lived access tokens limit blast radius while refresh rotation detects stolen token reuse immediately. Replaying an already-rotated refresh token revokes the entire session family; operators can tune `AUTH_ACCESS_TTL_SEC` without restarting.
     ```ts
     const session = await rotateRefreshToken(db, presentedToken);
     ```
     ![OAuth PKCE login verification](./login-flow.png)
  ```
  - **Point-First Sentence Rule (`Points -> Brief -> Full`)**:
    - Every numbered item (`1..N`) folds deterministically by sentence boundaries: **1st sentence = the standalone point** (shown at default `Points`, must make complete sense on its own without meta-openers like *"First, let's look at..."*), **2nd sentence = the reason or trade-off** (added at `Brief`), and **3rd+ sentences = concrete behavior, edge cases, or live verification outcomes** (revealed when clicking that item into its `.local-open` card or switching to `Full`, along with any indented fenced code blocks or `![caption](./shot.png)` screenshots under `$SPECOVO_ARTIFACTS_DIR`).
    - Write clear, natural human prose in the user's conversation language (keeping code identifiers, repo-relative paths, and CLI commands in English) — **never** paste raw `MUST` / `MUST NOT` RFC-2119 spec clauses into the review Markdown.
    - Omit `Out of scope:`, `Removed / Breaking:`, `Revision:` (Round >= 2), and `Blocking:` lines when unused; include `Blocking: <unresolved external/non-converging blocker>` only when explicit 2-step human override is required.
  - Approval Cards expose zero checkbox gates and zero inline feedback inputs: clicking `[ Approve ]` works in 1 click (or a 2-step inline `[ Override & Approve... ]` -> `[ Confirm Approve ]` button confirmation when `Blocking:` is present) and wakes you with `[System Approval Verified]` (on `acceptance`, running `spec-sync` to commit on `<worktree>` first and asking the user before merging onto `<target-branch>` & calling `specovo-bot finish`, unless auto-merge was already requested in-thread or in `MEMORY.md`). Users unfold individual items in-place, request changes by referencing item numbers `1..N`, or approve conversationally in the thread. Advancing stage or finishing via chat automatically locks any unclicked Approval Card.

## 3. Initialize a Project Group (Unbound Group + Group `Maintainer` Only)

```bash
specovo-bot init <project> [--repo <git-url>]
```
- `<project>` is the ASCII project/repository name (e.g. `demo-calc`, derived from the repo slug in `<git-url>` when only a URL is given). Omit `--repo` for `git init`, or pass `--repo <git-url>` (e.g. `https://...`, `http://...`, `ssh://...`, `git@...`) for `git clone`.
- Creates `MEMORY.md` with a starter template; immediately record any durable team conventions already mentioned during initialization into `MEMORY.md` via `read`/`edit`/`write`.

## 4. Start a Workflow Worktree (Bound Group, Idle Thread)

```bash
specovo-bot start <workflow-slug> [--base <ref>]
```
- `<workflow-slug>` is a unique semantic ASCII `kebab-case` identifier (`^[a-z0-9][a-z0-9-]{1,47}$`). Optional `--base <ref>` accepts any Git branch, tag, or commit SHA (defaulting to current `HEAD`; if a configured base branch such as `dev` lacks a local ref, check `origin/<branch>` via `git branch --track <branch> origin/<branch>` first before creating a new branch from `HEAD`).
- Provisions `worktrees/<workflow-slug>/` (code + `spec/` in one Git worktree), posts and `Pin`s the in-thread **Workflow Card** (`Grill` stage), and refreshes `Project Board`.

## 5. Update Active Workflow Stage (Bound Group Active Workflow Thread)

```bash
specovo-bot stage <grill|plan|apply|verify|sync> [--note "<localized-short-status>"]
```
- Updates persisted stage, refreshes `tasks.md` `- [x]` progress and `--note` directly on the user-facing **Workflow Card** and **Project Board** (write `--note` in the conversation language with zero host paths or internal debug jargon), auto-locks any superseded pending Approval Card, and provisions/wakes the workflow's `Herdr` workspace on `apply`/`verify`.

## 6. Finish or Abandon a Workflow (Merged Closeout OR Unfinished Abandon)

```bash
# Normal Merged closeout (after spec-sync & verified local target-branch merge):
specovo-bot finish [--branch <target-branch>]

# Abandon an unfinished workflow (this thread when <workflow-slug> is omitted, or cross-thread by <workflow-slug>):
specovo-bot finish --abandon [<workflow-slug>] [--project <project>]
```
- **Normal Merged Mode**: Auto-detects `<target-branch>` and landed commit SHA from `<repoPath>` (pass `--branch <target-branch>` explicitly whenever delivered to a different branch than `start --base` or when `--base` was a tag, commit SHA, or `origin/...` ref). Syncs the Cloud Docs `spec/` mirror from `<repoPath>`, locks any unclicked Approval Card, stops subagents and closes the workflow's `Herdr` workspace, deletes `worktrees/<slug>`, detaches the thread, marks & **`Unpin`s** the Workflow Card (`Merged`), refreshes `Project Board`, and posts the main-chat `Merged` broadcast. *(For PR workflows where `<target-branch>` is not yet merged into `<repoPath>`, hold off on `specovo-bot finish` until the PR lands unless `MEMORY.md` or the user prefers closing out upon PR creation.)*
- **Abandon Mode**: Available to any member of the bound group (or `Global Admin` DM with `--project <project>`). Stops subagents, closes the `Herdr` workspace, deletes `worktrees/<slug>` and its temporary branch, detaches the thread, tombstones & **`Unpin`s** the Workflow Card (`Abandoned`), and refreshes `Project Board`.

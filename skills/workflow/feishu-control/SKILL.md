---
name: feishu-control
description: >-
  Command reference and point-first TextFold Markdown review format for
  SpecOvO's internal `specovo-bot` control modules (`status`, `card`, `init`,
  `start`, `stage`, `finish`) across Global Admin DM, unbound groups, and bound
  project groups.
---

# `specovo-bot` Control Modules Reference

`specovo-bot` (`bash`, automatically signed to the current sender, chat, and thread) provides **6 decoupled functional modules** for inspecting state, rendering Feishu cards/docs, and managing workflow worktrees. Run `specovo-bot --help` anytime for scope-filtered usage.

### Scope & Default Resolution Rules (`--workflow` vs. DM-Only `--project`)

- **Project resolution (`--project <project>` is `Global Admin` DM ONLY)**:
  - **Bound project groups**: Automatically target the group's bound project. **Never pass `--project`** inside a project group (`specovo-bot` rejects `--project` in groups).
  - **`Global Admin` DM**: Not bound to a single project, so pass `--project <project>` whenever targeting a specific project (optional only on `status` and `card config` for global views).
- **Workflow resolution (`[--workflow <slug>]` is optional on active threads, required when idle)**:
  - **Omitting `--workflow <slug>`**: Automatically targets the active workflow attached to the current Feishu thread (`currentThreadWorkflow` in `specovo-bot status`, also exported as `$SPECOVO_WORKFLOW_SLUG` in `bash`).
  - **When the current thread has no active workflow (idle/already-closed thread, or DM)**: You **must** pass `--workflow <slug>` explicitly on `finish` (and run `specovo-bot start <workflow-slug>` first before `stage` or `card approval`, which only operate on their own thread's active workflow).

## 1. Read-Only Status (`Global Admin` DM or Bound Group)

```bash
# Bound project group:
specovo-bot status [--workflow <slug>]

# Global Admin DM:
specovo-bot status [--project <project>] [--workflow <slug>]
```
- **Bound group**: Returns `currentBranch`, `currentThreadWorkflow` (`"<slug>"` or `null`), `activeWorkflows`, `recentHistory`, and `effectiveConfig` (or full single-workflow detail when `--workflow <slug>` is passed).
- **`Global Admin` DM**: Omit `--project` for global defaults + all projects, or pass `--project <project>` (`--project <project> --workflow <slug>` for single-workflow detail).

## 2. Interactive Cards (`config`, `dashboard`, `approval`)

```bash
# Bound project group:
specovo-bot card config
specovo-bot card dashboard
specovo-bot card approval --phase <plan|acceptance> --file <md-path> [--workflow <slug>]

# Global Admin DM:
specovo-bot card config [--project <project>]
specovo-bot card dashboard --project <project>
```
- **`card config`**: In `Global Admin` DM, sends the **Global Config Card** (or a project's **Project Config Card** with `--project <project>`); in a bound group thread, posts the **Project Config Card** in-thread (`Maintainer`s save/reset; ordinary `Member`s view grayed-out `disabled: true` controls). Clicking `[ Config ]` on the pinned main-chat `Project Board` sends a per-user dismissible `[ Close ]` Feishu Ephemeral Card visible strictly to the clicking user.
- **`card dashboard`**: Refreshes (or re-creates and pins in main chat if missing) the single pinned **Project Workflows Dashboard Card** and syncs the group's top `chat_tab` **Project Board Cloud Doc** (in `Global Admin` DM, `--project <project>` sends a DM preview).
- **`card approval --phase <plan|acceptance> --file <md-path> [--workflow <slug>]`** (bound-group active workflow thread only): Write a **point-first TextFold Markdown** file (`# Replies that fold`) to `<artifactsDir>/review-<phase>.md` or `$SPECOVO_ARTIFACTS_DIR/review-<slug>.md` (using built-in `write` or `bash` into `projects/<project>/artifacts/` — **never** write it to `/tmp/...` in one `bash` call for a later command, because `bwrap` uses an ephemeral per-command `/tmp`), then run this command to upload any referenced local screenshots and post the **In-Thread Approval Card** (defaulting to `Points` with per-item 3-level click cycling `Points -> Brief -> Full -> Points` in `.local-open` rounded cards and global `[ Points ] [ Brief ] [ Full ]` zoom, auto-superseding any earlier pending card in this thread):
  ```markdown
  # Add OAuth2 PKCE Login

  Add PKCE S256 authorization code login with 30-minute rotating access tokens so browser clients sign in without static secrets.

  1. Enforce S256 PKCE code challenges on every `/oauth/authorize` request. Plaintext `code_challenge_method=plain` lets intercepted authorization codes be replayed on mobile custom-scheme redirects. The callback rejects missing or non-S256 verifiers with HTTP 400 `invalid_grant` and records an audit counter.
  2. Rotate refresh tokens atomically with a 30-minute access token TTL. Short-lived access tokens limit blast radius while refresh rotation detects stolen token reuse immediately. Replaying an already-rotated refresh token revokes the entire session family; operators can tune `AUTH_ACCESS_TTL_SEC` without restarting.
     ```ts
     const session = await rotateRefreshToken(db, presentedToken);
     ```
     ![OAuth PKCE login verification](./login-flow.png)
  ```
  - **Point-First 3-Sentence Rule (`Points -> Brief -> Full`)**:
    - Every substantive numbered item (`1..N`) MUST contain **at least 3 separate period-terminated sentences (`。` or `.`)** so all 3 TextFold tiers (`Points`, `Brief`, `Full`) provide distinct progressive detail:
      1. **1st sentence (`Points`)**: A **short 1-line standalone conclusion** (aim for `<= 35` CJK chars or `<= 20` words, ending with `。` / `.`; **do not** chain multiple clauses with semicolons `；` / `;` inside sentence 1, and avoid meta-openers like *"First, let's look at..."*).
      2. **2nd sentence (`Brief`)**: The **reason, trade-off, or core mechanism** (ending with its own `。` / `.`).
      3. **3rd+ sentences (`Full`)**: **Concrete thresholds, edge cases, compatibility rules, or live verification outcomes** (each ending with `。` / `.` rather than gluing sentences 2 and 3 together with `；`, followed by any indented fenced code blocks or `![caption](./shot.png)` screenshots under `$SPECOVO_ARTIFACTS_DIR`).
    - Write clear, natural human prose in the user's conversation language (keeping code identifiers, repo-relative paths, and CLI commands in English) — **never** paste raw `MUST` / `MUST NOT` RFC-2119 spec clauses into the review Markdown.
    - Keep the opening overview to 1–2 natural sentences summarizing what the plan or outcome achieves (decide by your own judgment what context belongs in prose — do not pad with boilerplate non-goal lists); omit `Blocking:` unless an unresolved external/non-converging blocker genuinely requires 2-step human override.
  - Approval Cards expose zero checkbox gates and zero inline feedback inputs: clicking `[ Approve ]` works in 1 click (or a 2-step inline `[ Override & Approve... ]` -> `[ Confirm Approve ]` button confirmation when `Blocking:` is present) and wakes you with `[System Approval Verified]` (on `acceptance`, running `spec-sync` to commit on `<worktree>` first while preserving `<worktree>`, then asking the user whether to merge onto `<target-branch>` [`Merged`] or close out keeping `specovo/<slug>` [`specovo-bot finish --no-merge` -> `Finished`], unless auto-merge was already requested in-thread or in `MEMORY.md`). Users unfold individual items in-place, request changes by referencing item numbers `1..N`, or approve conversationally in the thread. Advancing stage or finishing via chat automatically locks any unclicked Approval Card.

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
- `<workflow-slug>` is a unique semantic ASCII `kebab-case` identifier (`^[a-z0-9][a-z0-9-]{1,47}$`, checked atomically against active/historical `state/`, `worktrees/`, Git `specovo/<slug>` branches, and base-tree `spec/changes/{<slug>,archive/*-<slug>}`; pick a more specific semantic slug if a collision is reported). Optional `--base <ref>` accepts any Git branch, tag, or commit SHA (defaulting to current `HEAD`; if a configured base branch such as `dev` lacks a local ref, check `origin/<branch>` via `git branch --track <branch> origin/<branch>` first before creating a new branch from `HEAD`).
- Provisions `worktrees/<workflow-slug>/` (code + `spec/` in one Git worktree), posts and `Pin`s the in-thread **Workflow Card** (`Grill` stage), and refreshes `Project Board`.

## 5. Update Active Workflow Stage (Bound Group Active Workflow Thread)

```bash
specovo-bot stage <grill|plan|apply|verify|sync> [--note "<localized-short-status>"] [--workflow <slug>]
```
- Targets the current thread's active workflow (if `--workflow <slug>` is passed explicitly, validates that it belongs to the current thread). Updates persisted stage, refreshes `tasks.md` `- [x]` progress and `--note` on the **Workflow Card** and **Project Board** (write `--note` in the conversation language with zero host paths), auto-locks any superseded pending Approval Card, and provisions/wakes the workflow's `Herdr` workspace on `apply`/`verify`.

## 6. Finish or Abandon a Workflow (`Merged` | `--no-merge` `Finished` | `--abandon` `Abandoned`)

```bash
# 1) Merged closeout (run Git merge into <target-branch> FIRST, then call finish):
specovo-bot finish [--branch <target-branch>] [--workflow <slug>]

# 2) Unmerged branch-preserving Finished closeout (deletes worktree, keeps Git branch specovo/<slug>):
specovo-bot finish --no-merge [--workflow <slug>]

# 3) Abandon an unfinished workflow (deletes worktree + temporary branch):
specovo-bot finish --abandon [--workflow <slug>]

# From Global Admin DM (both --project and --workflow are required):
specovo-bot finish [--branch <target-branch> | --no-merge | --abandon] --project <project> --workflow <slug>
```
- **Merged Mode (`finish [--branch <target-branch>] [--workflow <slug>]`)**: `specovo-bot finish` **never** runs `git merge` internally — merge `specovo/<slug>` into `<target-branch>` in Git first (under `flock`), then invoke `finish`. Verifies Git merge ancestry on `<target-branch>` (failing closed without deleting `<worktree>` or `specovo/<slug>` if unmerged, and auto-detecting `<target-branch>` unless `--branch` overrides), syncs the Cloud Docs `spec/` mirror from `<repoPath>`, locks any open Approval Card, stops subagents and closes `Herdr`, deletes `worktrees/<slug>` **and** merged branch `specovo/<slug>`, detaches the thread, marks & **`Unpin`s** the Workflow Card (`Merged`), refreshes `Project Board` (enabling 2-step `[ Revert ]`), and posts the green main-chat **`Merged`** broadcast. Also accepts `--workflow <slug>` to upgrade a previously `--no-merge` `Finished` branch to `Merged` once merged in Git.
- **Finished Mode (`finish --no-merge [--workflow <slug>]`)**: Closes out a synced workflow without merging into `<target-branch>`: locks any open Approval Card, stops subagents and closes `Herdr`, deletes `worktrees/<slug>` **while preserving Git branch `specovo/<slug>`**, detaches the thread, marks & **`Unpin`s** the Workflow Card (`Finished`), refreshes `Project Board` (`Finished` in `History` without `[ Revert ]`, keeping `specovo/<slug>` visible on the Git Graph), and posts the turquoise main-chat **`Finished`** broadcast (`specovo/<slug> · <sha7>`).
- **Abandon Mode (`finish --abandon [--workflow <slug>]`)**: Stops subagents, closes `Herdr`, deletes `worktrees/<slug>` and its temporary branch, detaches the thread, tombstones & **`Unpin`s** the Workflow Card (`Abandoned`), and refreshes `Project Board` with zero delivery broadcast.

---
name: feishu-control
description: >-
  Command reference and ReviewSubmission JSON schema for SpecOvO's internal
  `specovo-bot` control modules (`status`, `card`, `init`, `start`, `stage`,
  `finish`) across Global Admin DM, unbound groups, and bound project groups.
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
specovo-bot card approval --phase <plan|acceptance> --file <json-path> [--workflow <slug>]
```
- **`card config`**: in `Global Admin` DM, sends the **Global Config Card** (or a project's **Project Config Card** when `--project <project>` is passed); in a bound group thread, posts the **Project Config Card** in-thread (`Maintainer`s save/reset).
- **`card dashboard`**: refreshes (or re-creates and pins in main chat if missing) the single pinned **Project Workflows Dashboard Card** and syncs the group's top `chat_tab` **Project Board Cloud Doc** (in `Global Admin` DM, `--project <project>` sends a DM preview).
- **`card approval --phase <plan|acceptance> --file <json-path> [--workflow <slug>]`** (bound-group workflow thread): write a validated TextFold JSON file (strict `additionalProperties: false` — do not invent extra keys) to `<artifactsDir>/review-<phase>.json` or `$SPECOVO_ARTIFACTS_DIR/review-<slug>.json` (using built-in `write` or `bash` into `projects/<project>/artifacts/` — **never** write it to `/tmp/...` in one `bash` call for a later command, because `bwrap` uses an ephemeral per-command `/tmp`), then run this command to publish the folded **Review Cloud Doc** (auto-uploading `screenshots` from anywhere under `$SPECOVO_ARTIFACTS_DIR`, including `artifacts/<slug>/`, `artifacts/attachments/`, and `artifacts/tmp/`) and post the **In-Thread Approval Card** (auto-superseding any earlier pending card in this thread):
  ```json
  {
    "title": "Add OAuth2 PKCE Login",
    "goal": "One-sentence goal shown at the top of the card and review doc.",
    "outOfScope": ["Legacy session cookie migration"],
    "removedOrBreaking": [],
    "revisionDeltas": [
      {
        "priorFeedback": "Optional (Round >= 2): feedback or inline comment addressed",
        "resolutionSummary": "How the spec or implementation was updated",
        "quote": "Optional Cloud Doc quoted text",
        "targetFile": "Optional repo-relative path",
        "relatedItemId": "Optional matching item id"
      }
    ],
    "blockingFindings": [],
    "items": [
      {
        "id": "token-ttl",
        "tier": "yellow",
        "takeaway": "L1 one-sentence decision or verified outcome (always visible; yellow items render numbered 1..N on the card so users can reference item numbers in chat).",
        "key": "L2 rationale, trade-offs, or blast-radius check (expanded by default for yellow, folded for green).",
        "full": "L3 verbatim Spec clauses (plan) or executed commands + observed output (acceptance).",
        "sourcePath": "Optional repo-relative path",
        "ioSampleCode": "Optional CLI/API/test I/O snippet",
        "screenshots": ["login-flow.png", { "filePath": "error-state.png", "caption": "Optional localized caption" }],
        "touchedInCurrentRound": true
      }
    ]
  }
  ```
  - **Localization & Schema Notes**: Write all human-facing prose (`title`, `goal`, `outOfScope`, `removedOrBreaking`, `revisionDeltas`, `blockingFindings`, `takeaway`, `key`, `full`, `caption`) in the user's conversation language while keeping `id`, `tier`, repo-relative paths, and CLI commands in English. Omit optional fields (`outOfScope`, `removedOrBreaking`, `revisionDeltas`, `blockingFindings`, `sourcePath`, `ioSampleCode`, `screenshots`, `touchedInCurrentRound`) when unused; populate `blockingFindings` only when surfacing unresolved external/non-converging blockers that require explicit human override.
  - Approval Cards expose zero checkbox gates and zero inline feedback inputs: clicking `[ Approve ]` works in 1 click (or a 2-step inline `[ Override & Approve... ]` -> `[ Confirm Approve ]` button confirmation when `blockingFindings` is non-empty) and wakes you with `[System Approval Verified]`. Users request changes, confirm specific numbered `1..N` `yellow` items, or approve conversationally via normal thread messages — during `plan_review` or `outcome_review`, any unresolved inline comments in the Review Cloud Doc are automatically attached to your turn via `[System Context — Unresolved Review Cloud Doc Comments]` (reply to and resolve addressed comment threads via `lark-cli drive --as bot` `+add-reply` / `+resolve-comment`). Advancing stage or finishing via chat automatically locks any unclicked Approval Card.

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

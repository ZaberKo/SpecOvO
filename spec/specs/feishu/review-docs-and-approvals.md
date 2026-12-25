# 1:1 `spec/` Cloud Docs Mirror, Structured TextFold Review Docs & In-Thread TextFold-Zoomable Approval Cards

## Purpose & Scope

Owns per-project Feishu Cloud Docs (`docx`) synchronization of `<repo>/spec/`, single-page Plan Review and Outcome Acceptance Cloud Docs rendered deterministically from structured TextFold JSON (`takeaway` -> `key` -> `full` + `projects/<project>/artifacts/<slug>/` and `projects/<project>/artifacts/tmp/` screenshot uploads), **in-thread** Linear-grade TextFold-zoomable Approval Cards (separate timeline message instances for `plan` and `acceptance`) with deterministic bound-group member `operator.open_id` `[ Approve ]` verification, inline feedback input + Cloud Doc inline-comment bundling, busy-thread approval wake queueing, automatic stale-card superseding/closing on follow-up thread discussion or stage advance, and structured system wake events delivered to `Orchestrator`. Excludes hosted live-preview web servers for target applications.

## Concepts & State

- **1:1 `<repo>/spec/` Cloud Docs Tree**: Per-project Cloud Docs root folder mirroring `<repo>/spec/` (`OVERVIEW`, `CONSTITUTION`, `specs/<domain>/<capability>`, and `changes/archive/<YYYY-MM-DD>-<slug>/`).
- **Single Structured TextFold Review JSON Contract (`specovo-bot card approval --phase <plan|acceptance> --file <json-path> [--workflow <slug>]`)**:
  - Validated strictly via `TypeBox` (`ReviewSubmissionSchema`, `additionalProperties: false`, reading `--file` strictly from `projects/<project>/artifacts/<slug>/`, `projects/<project>/artifacts/tmp/` [`projects/<project>/artifacts/`], `worktrees/<slug>/`, `/tmp`, or `os.tmpdir()`):
    - `title`: Concise human-readable review title.
    - `goal`: 1-sentence goal displayed in the pinned top callout and card lead.
    - `outOfScope?: string[]` & `removedOrBreaking?: string[]`: Explicit boundaries highlighted upfront.
    - `revisionDeltas?: Array<{ priorFeedback: string; resolutionSummary: string; quote?: string; targetFile?: string; relatedItemId?: string }>`: Displayed on Round `>= 2` (auto-synthesizing a fallback entry on Round `>= 2` if omitted).
    - `blockingFindings?: string[]`: Optional unresolved external or non-converging blockers rendered as a `🔴` Blocking Issues banner on the in-thread Approval Card (`riskTier: "red"`), disabling direct `[ Approve ]` in favor of a 2-step override (`[ Override Blocking Issue... ]` -> mandatory non-empty `override_reason` + confirm dialog).
    - `items: Array<{ id: string; tier: "yellow" | "green"; takeaway: string; key: string; full: string; sourcePath?: string; ioSampleCode?: string; screenshots?: Array<string | { filePath: string; caption?: string }>; touchedInCurrentRound?: boolean }>` (`minLength: 1`).
  - Simultaneously drives **two** native Feishu surfaces from one single source of truth:
    1. **Single-Page Folded Review Cloud Doc (`docx`)**: Pinned top callout + L1 `takeaway` heading (`🟡`/`🟢`) -> L2 `key` rationale/trade-offs (`🟡` `folded: false`, `🟢` `folded: true`) -> L3 `full` verbatim Spec clauses or executed commands/outputs + uploaded `artifacts/<slug>/` or `artifacts/tmp/` screenshots (`folded: true`).
    2. **In-Thread Linear-Grade Approval Card (`schema: "2.0"`)**: Posted directly at the bottom of the active project group Thread (never hidden in DM), creating **separate timeline card instances** for `phase: "plan"` and `phase: "acceptance"`.

## Requirements & Scenarios

### 1:1 `spec/` Cloud Docs Tree Synchronization & Archive Lifecycle

SpecOvO MUST mirror each project's in-repo `<repo>/spec/` hierarchy (`OVERVIEW`, `CONSTITUTION`, `specs/<domain>/<capability>`, and `changes/archive/<YYYY-MM-DD>-<slug>/`) into its dedicated Feishu Cloud Docs folder upon baseline initialization and finalized workflow merges (`specovo-bot finish`).

- **Scenario: Finalized merge syncs living Cloud Docs and archives change folder**
  - **WHEN** a workflow modifying `specs/auth/session.md` and `CONSTITUTION.md` completes `spec-sync`, merges onto its target branch, and runs `specovo-bot finish`
  - **THEN** SpecOvO updates the mirrored `CONSTITUTION`, `OVERVIEW`, and `specs/auth/session` Cloud Docs and syncs the archived change entry under `changes/archive/`.

### Single-Page Inlined Review Doc & 3-Layer Risk-Asymmetric `TextStyle.folded` Layout

When `Orchestrator` runs `specovo-bot card approval --phase <plan|acceptance> --file <json-path> [--workflow <slug>]`, SpecOvO MUST validate the JSON file against `ReviewSubmissionSchema` (accepting `--file` inside `projects/<project>/artifacts/<slug>/`, `projects/<project>/artifacts/tmp/` [`projects/<project>/artifacts/`], `worktrees/<slug>/`, or `/tmp`, persisting a canonical copy to `projects/<project>/artifacts/<slug>/review-<phase>-r<round>.json` for post-restart lazy re-hydration, and resolving any `screenshots` strictly within `projects/<project>/artifacts/<slug>/`, `projects/<project>/artifacts/tmp/`, or `/tmp` while rejecting any escape to other `SPECOVO_HOME` paths or sibling projects) and render **1 unified single-page Feishu Cloud Doc** structured with native `docx` callouts and 3-layer `TextStyle.folded` collapsible headings:
1. **Pinned Top Callout (Unfolded)**: States the 1-sentence `goal`, explicit `outOfScope` items, `removedOrBreaking` behaviors, and (on Round `>= 2`) `revisionDeltas` mapping each prior feedback item to its resolution while collapsing untouched items (`touchedInCurrentRound: false`).
2. **L1 Decision / Outcome Headings (`takeaway`, Always Visible)**: Concrete decision statement or verified scenario outcome prefixed with `🟡` (attention/implicit decision/unverified boundary) or `🟢` (routine).
3. **L2 Rationale & Trade-Offs (`key`, Risk-Asymmetric Default)**: `🟡` headings default to **`folded: false` (expanded)**; `🟢` headings default to **`folded: true` (collapsed)**.
4. **L3 Verbatim Clauses / Live Execution Proofs (`full`, Default `folded: true`)**: Nested collapsible blocks holding verbatim `Spec` clauses (Plan Review) or executed commands, observed I/O samples (`ioSampleCode`), and uploaded verification screenshots (Outcome Acceptance).

- **Scenario: Review JSON and screenshots stored under `projects/<project>/artifacts/tmp/` or `projects/<project>/artifacts/<slug>/` publish cleanly while sibling `SPECOVO_HOME` paths are rejected**
  - **WHEN** `Orchestrator` writes `projects/alpha/artifacts/tmp/review-add-oauth.json` referencing screenshots inside `projects/alpha/artifacts/add-oauth/` and `projects/alpha/artifacts/tmp/`, vs. a malicious screenshot path pointing to `SPECOVO_HOME/.env` or `projects/beta/artifacts/other/shot.png`
  - **THEN** `specovo-bot card approval` accepts the `projects/alpha/artifacts/tmp/` JSON and uploads both `projects/alpha/artifacts/{add-oauth,tmp}` screenshots cleanly, while rejecting the `SPECOVO_HOME/.env` and `projects/beta/...` paths with a sandbox boundary error.
- **Scenario: Multi-item review submission rendered on Round 1 and Round 2**
  - **WHEN** `Orchestrator` submits a `ReviewSubmissionSchema` JSON with 1 `🟡` item and 4 `🟢` items on Round 1, and later submits Round 2 with `revisionDeltas`
  - **THEN** Round 1 renders all 5 items in 1 single-page Cloud Doc with only the `🟡` item's L2 expanded (`folded: false`) and all L3 blocks collapsed (`folded: true`), and Round 2 pins `revisionDeltas` in the top callout.

### In-Thread Linear-Grade TextFold Approval Cards, Structured `Orchestrator` Wake Events & Auto-Superseding / Auto-Closing

SpecOvO MUST post Approval Cards **directly inside the project group Thread** (`reply_in_thread: true`, as distinct timeline message instances for `phase: "plan"` and `phase: "acceptance"`), styled with headerless pure-white Linear-grade CardKit 2.0 visual craft (`header` omitted, 1-row `column_set` top bar with phase/round/tier `<text_tag>` badges, workflow title + `` `<slug>` `` context, & bordered Review Doc link button, `interactive_container` item cards, never nesting `form` inside `collapsible_panel`):
- **Built-In TextFold Multi-Level Zoom on the Card**:
  - Default **Risk-Asymmetric View (`Brief`)**: `🟡` items display `takeaway` + `key` rationale upfront, while `🟢` items display compact 1-line `takeaway` bullets.
  - Inline TextFold zoom bar (`[ Points ] [ Brief ] [ Full ]`): Any thread viewer can switch the card body in-place between `Points` (all 1-line `takeaway`s), `Brief` (risk-asymmetric `key` view), and `Full` (`takeaway` + `key` + `full` details inline inside chat without leaving Feishu chat), preserving any ticked `🟡` `checker` state across zoom toggles.
  - Top bar includes a direct link to the single-page Review Cloud Doc for viewing full screenshots or leaving inline selection comments.
- **Bound-Group Trusted-Developer `[ Approve ]`, `blockingFindings` Override, Busy-Thread Queueing & Auto-Locking**:
  - Every `🟡` item renders an explicit Card 2.0 `checker` checkbox; backend TypeScript MUST block direct `[ Approve ]` until all `🟡` `checker` items are ticked. When `blockingFindings` is non-empty (`riskTier: "red"`), direct `[ Approve ]` is replaced by `[ Override Blocking Issue... ]`, opening a `red_override_form` requiring a **mandatory non-empty `override_reason`** plus secondary Feishu `confirm` dialog.
  - Clicking `[ Approve ]` (or confirming a `red_override_form` override) MUST deterministically verify that `operator.open_id` is an authorized member of the bound project group (`Maintainer` or `Member`, rejecting non-member clicks with a permission toast), lock the card in-place to `Approved by <Member Name>` (green border, collapsing items into a `Reviewed Items (N)` panel [`expanded: false`] with zero duplicate disabled status buttons), refresh the pinned Dashboard Card + `chat_tab` Board Doc, and wake the thread's `Orchestrator` session with a structured `[System Approval Verified]` message (`phase: "plan" | "acceptance"`, `workflow`, `approvedBy`, `checkedItems` — queued cleanly until quiescence if the thread is currently busy, and never posted as a visible chat message bubble).
- **Frictionless Disagreement — Inline Card Feedback OR Natural Thread Discussion**:
  - Below `[ Approve ]`, provide a clean inline `form` containing 1 feedback `input` ("Describe requested changes (optional if you commented in the Cloud Doc)...") and a **`[ Submit Changes ]`** button.
  - Submitting `[ Submit Changes ]` fetches any unresolved inline comments (`quote` + `reply_list`) from the linked Review Cloud Doc, marks the card `Changes Requested by <Name>` (collapsing items into `Reviewed Items (N)` [`expanded: false`]), refreshes the Dashboard/Board Doc, and wakes `Orchestrator` (or queues until quiescence if busy) with `[System Revision Requested]` containing both `cardFeedback` and `cloudDocComments`. Both in-thread Approval Card callbacks (`approval.*`) and Thread Progress Card callbacks (`progress.*`) MUST lazily re-hydrate their card controllers from persisted `state/<slug>.jsonc` and `projects/<project>/artifacts/<slug>/review-<phase>-r<round>.json` after a daemon restart or server migration so buttons remain active across restarts.
  - If users ignore the card buttons and simply **reply in the thread below** to discuss changes or confirm verbally, `Orchestrator` handles the conversation naturally: posting a new `specovo-bot card approval` round automatically updates the earlier unapproved Approval Card in-place to `Superseded by Round <N>` (with items collapsed into `Reviewed Items (N)`), while advancing past the review phase via `specovo-bot stage apply|verify|sync`, `finish`, or `finish --abandon` automatically locks the unclicked Approval Card in-place as `Closed` (collapsing `Reviewed Items (N)` and disabling its buttons so stale cards can never be clicked accidentally).

- **Scenario: Bound-group developer zooms an in-thread Approval Card via TextFold, ticks `🟡` items, and clicks `[ Approve ]` to wake `Orchestrator`**
  - **WHEN** `Orchestrator` submits a `phase: "plan"` review JSON with 1 `🟡` item and 3 `🟢` items, a project group member clicks `[ Full ]` on the in-thread card to inspect details inline, ticks the `🟡` `checker`, and clicks `[ Approve ]` (while an outsider not in `project.jsonc` `maintainers`/`members` clicking `[ Approve ]` is rejected with a toast)
  - **THEN** the card zooms in-place without losing state, verifies project group membership via `open_id`, locks in-place to `Approved by <Name>`, updates the Dashboard Card and `chat_tab` Board Doc, and delivers `[System Approval Verified]` (`phase: "plan"`) to `Orchestrator` to launch background coding.
- **Scenario: Inline feedback input + Cloud Doc comments wake `Orchestrator`, while direct thread chat auto-supersedes or closes old pending cards**
  - **WHEN** a reviewer leaves 2 inline comments in the Acceptance Cloud Doc and submits `"Fix empty-state button alignment too"` via `[ Submit Changes ]` on the in-thread card (or replies directly in the thread below to request Round 2 or confirm merge verbally)
  - **THEN** `[ Submit Changes ]` bundles the card text and 2 Cloud Doc quotes into `[System Revision Requested]` for incremental worktree rework, and any unapproved Round 1 card is locked in-place as `Changes Requested`, `Superseded by Round 2`, or `Closed`.

### Explicit Batch Revision via Native Cloud Docs Inline Selection Comments

Keep the review Cloud Doc stable while reviewers read and comment; fetch unresolved selection comments (`quote` + `reply_list` + `docToken`) upon `[ Submit Changes ]` (or when `Orchestrator` inspects comments during thread-discussed revisions), revise `<worktree>/spec/changes/<slug>/` and/or code incrementally in `projects/<project>/worktrees/<slug>/`, reply to and resolve addressed comment threads via `lark-cli drive --as bot` / Drive comments OpenAPI, and publish the next review round.

## UX & Taste Constraints

- Preserve full canonical fidelity inside L3 `full` blocks while keeping L1 `takeaway` and L2 `key` concise and scannable on mobile screens.
- Visual verification proofs rely on live `Reviewer` execution outputs and headless-browser screenshots saved under `projects/<project>/artifacts/<slug>/` and uploaded into the Acceptance Cloud Doc (zero hosted target-app preview servers).

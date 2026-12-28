## Why

Group members clicking `[ Config ]` on the pinned `Project Workflows Dashboard Card` currently spam a group-wide message into main chat and let non-`Maintainer`s edit fields before rejecting on `[ Save ]`, while Dashboard rows render distracting brown (`orange`) borders and `Confirm` pills. Meanwhile, per-round `Review Doc` Cloud Docs duplicate in-thread reviews with hard-to-read spec dumps, and the 3-tier JSON `ApprovalCard` diverges from authentic TextFold (`./tmp/textfold`) point-first Markdown and click-to-unfold reading ergonomics. Overhauling these CardKit 2.0 surfaces delivers private per-user ephemeral Config Cards with native `disabled: true` read-only controls for `Member`s, retires `Review Doc` Cloud Docs completely, and aligns `ApprovalCard` 1:1 with TextFold's point-first Markdown authoring and `.local-open` per-item folding.

## Affected Capabilities

- `feishu/cardkit-control-panels.md`
- `feishu/review-docs-and-approvals.md`
- `feishu/bot-and-thread-cards.md`
- `agents/orchestrator-and-subagents.md`
- `storage/config-and-state.md`
- `execution/worktree-and-sandbox.md`

## Out of Scope

- Changing the 1:1 `<repo>/spec/` Cloud Docs mirror (`SpecCloudDocsMirror` synced on `specovo-bot finish`) or the top `chat_tab` HTML5 `Project Board` Cloud Doc (`boardDocToken`) synchronization lifecycle.
- Retaining legacy backward-compatibility shims for old `{ id, tier, takeaway, key, full }` JSON review files.

## Global Updates

### `spec/OVERVIEW.md`

1. **`## 1. Mission & Positioning`**: Remove `+ single-page folded Review Docs` so Cloud Docs usage states `(top chat_tab zero-config All-in-One Linear-grade HTML5 Project Board & Macro Workflow Git Graph synced on workflow state transitions and manual [ Refresh ], plus the 1:1 <repo>/spec/ Cloud Docs mirror synced on workflow finish)`.
2. **`## 2. Glossary`**:
   - **`Project Maintainer (Maintainer)`**: Clarify that `Maintainer`s edit/save/reset the `Project Config Card`, whereas `Member`s view it in native `disabled: true` read-only mode (and `[ Config ]` on the pinned Dashboard Card sends a per-user Feishu Ephemeral Card visible only to the clicker).
   - **`Project Member (Member)`**: Remove `(auto-attaching unresolved Review Doc comments)`.
   - **`5-Verb Lifecycle & In-Thread TextFold Checkpoints`**: Update `specovo-bot card approval --phase <plan|acceptance> --file <review.md> [--workflow <slug>]` to describe point-first Markdown reviews rendered directly as in-thread TextFold Approval Cards (defaulting to `Points` with per-item click-to-unfold `.local-open` cards and global `[ Points | Brief | Full ]` zoom, with zero per-round Review Cloud Docs).
3. **`## 3. Capability Map`**:
   - `storage/config-and-state.md` & `execution/worktree-and-sandbox.md`: Update `review-<phase>-r<round>.json` / `review JSONs` references to `review-<phase>-r<round>.md` point-first Markdown snapshots.
   - `agents/orchestrator-and-subagents.md`: Remove `auto-attached Review Cloud Doc comment context` and update `card approval` references to point-first Markdown `.md` files.
   - `feishu/cardkit-control-panels.md`: Update `Project Config Card` description to `per-user ephemeral main-chat [ Close ] vs. in-thread, native disabled: true read-only controls for non-Maintainers`.
   - `feishu/review-docs-and-approvals.md`: Update summary to `1:1 <repo>/spec/ Cloud Docs tree mirror and point-first TextFold Markdown (projects/<project>/artifacts/ --file and inline card screenshot uploads) rendering in-thread Linear TextFold Approval Cards (defaulting to Points with borderless folded items, per-item click-to-unfold .local-open cards, global [ Points | Brief | Full ] zoom, indexed in state/bot-cards.json for quote-reply lookup, bound-group member 1-click [ Approve ] & 2-step inline Blocking override, thread-native feedback, lazy re-hydration, and Superseded/Closed auto-locking)`.

### `spec/CONSTITUTION.md`

1. **`## 2. Architectural & Security Boundaries`**:
   - Under `projects/<project>/artifacts/`: Update `workflow review JSONs` to `workflow point-first review Markdown snapshots (review-<phase>-r<round>.md)`.
   - Under **`Clean 3-Role Deterministic RBAC`** (`2. Group Maintainer`): Clarify that clicking `[ Config ]` on a group's pinned `Project Board` delivers a per-user Feishu Ephemeral Card (`ephemeral/v1/send`, deleted via `ephemeral/v1/delete` on `[ Close ]` or re-open), rendering all form controls natively `disabled: true` (without `[ Save ]` / `[ Reset ]`) for non-`Maintainer` `Member`s while enforcing `operator.open_id` server-side on every mutating callback.
   - Under **`Implicit Decisions` contract**: Replace `(surfaced "tier": "yellow" on Outcome Acceptance)` with `(surfaced as numbered items in the point-first Outcome Acceptance Markdown)`.
2. **`## 3. Conventions & Taste`**:
   - Under **`Headerless Pure-White Linear-Grade CardKit 2.0 Craft`**: Replace `post a dismissible [ Close ] Project Config Card directly in main chat when clicked from the pinned board` with `send a per-user dismissible [ Close ] Ephemeral Project Config Card (ephemeral/v1/send, disabled: true read-only for ordinary Members) when clicked from the pinned board (or post in-thread when summoned inside a thread)`, and specify quiet `grey` borders on normal and awaiting-review `ProjectDashboardCard` workflow rows (reserving `red` strictly for `blocked` rows and active 2-step `Confirm Abandon` / `Confirm Revert` prompts).
   - Under **`pi`-Style Hierarchical Quiescent StreamingReplyCard, [ Stop ] Interrupt & Structured TextFold Approvals**: Remove single-page folded Review Cloud Docs and `ReviewSubmissionSchema` JSON; state that Approval Cards render directly from a point-first TextFold Markdown file (`specovo-bot card approval --phase <plan|acceptance> --file <review.md> [--workflow <slug>]`) defaulting to `Points` with borderless folded `1..N` items, per-item click-to-unfold `.local-open` cards (supporting inline uploaded verification screenshots), and global `[ Points | Brief | Full ]` zoom (zero per-round Review Cloud Docs and zero Cloud Doc comment polling).
   - Under **`3-Namespace Actor-Scoped Skills`**: Replace `Cloud Doc comments, and card approval JSON prose` with `and card approval point-first Markdown prose` (with zero `MUST/MUST NOT` RFC-2119 spec dumps).

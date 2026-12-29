## Why

`StreamingReplyCard` hard-truncates `Subagent` task prompts and completion previews, renders coalesced `Subagent` steps as an expanded multi-line dump rather than a 1-line collapsed row, folds active `running` `Subagent` steps before older completed `Orchestrator` blocks, and ignores Feishu's `30 KB` serialized payload limit (`200860`), while teams also need a symmetric `workflow.showActivity` toggle (default `true`, retiring duplicate `workflow.web.provider`) that replaces verbose `Thinking`/`Tool` collapsible boxes with a clean 4-line rolling live progress ticker + spinner during execution (auto-clearing on completion) and renders all custom `Subagent`/Mailbox/Web tools cleanly across both verbose and compact modes. In addition, clicking `[ Close ]` on an Ephemeral Config Card deletes the card synchronously before returning the `card.action.trigger` ACK (causing a Feishu client error toast), TextFold Approval Cards lack a clear top-left section subheading below the lead divider (`Plan Points · <N>` / `Acceptance Checks · <N>`) across active and resolved states, `Subagent` and workflow prompts paraphrase `Coder`/`Reviewer` outputs instead of relaying technical findings and `$SPECOVO_ARTIFACTS_DIR/<slug>/reviewer-report-r<N>.md` verbatim, and clicking `[ Approve ]` on `Outcome Acceptance` merges directly into the source branch and destroys the worktree without first committing `spec-sync` and confirming merge intent with the user.

## Affected Capabilities

- `storage/config-and-state.md`
- `execution/worktree-and-sandbox.md`
- `agents/orchestrator-and-subagents.md`
- `feishu/cardkit-control-panels.md`
- `feishu/bot-and-thread-cards.md`
- `feishu/review-docs-and-approvals.md`

## Out of Scope

- Splitting `Subagent` runs into separate Feishu chat messages outside the parent `StreamingReplyCard`.
- Flattening `workflow.web: { enabled?: boolean }` into a top-level boolean or altering `SPECOVO_HOME/web-search.json` routing semantics.
- Adding a third standalone CardKit merge-approval card after `Outcome Acceptance`.

## Global Updates

### `spec/OVERVIEW.md`

1. **`## 2. Glossary` & `## 3. Capability Map`**:
   - `5-Verb Lifecycle & In-Thread TextFold Checkpoints` / `feishu/review-docs-and-approvals.md`: Note that all TextFold Approval Cards display a clear top-left section subheading below the lead divider (`Plan Points · <N>` on `Plan Review`, `Acceptance Checks · <N>` on `Outcome Acceptance`), preserve interactive TextFold `Points`/`Brief`/`Full` folding, per-item `.local-open` unfold, and inline verification screenshots across `Approved` / `Closed` / `Superseded` states (with resolved bound-group member display names), and on `Outcome Acceptance` `[ Approve ]` transition to `Sync` to commit `spec-sync` on `<worktree>` first before asking the user in-thread whether to merge back into `<baseBranch>` and close out via `specovo-bot finish` (unless thread instructions or `MEMORY.md` explicitly requested immediate merge).
   - `storage/config-and-state.md`: Update `symmetric config.jsonc` summary to include `workflow.showActivity` (`boolean`, default `true`) and note `workflow.web` as `{ enabled?: boolean }` (retiring `workflow.web.provider`).
   - `execution/worktree-and-sandbox.md` & `agents/orchestrator-and-subagents.md`: Note lossless verbatim `Orchestrator ⇄ Subagent ⇄ Coder/Reviewer` technical feedback relay backed by `$SPECOVO_ARTIFACTS_DIR/<slug>/reviewer-report-r<N>.md`, decoupled `spec-sync` commit vs. user-confirmed target-branch merge + `specovo-bot finish` (keeping `[ Abandon ]` available during `Sync`), and native `SPECOVO_HOME/web-search.json` search routing.
   - `feishu/bot-and-thread-cards.md`: Update `StreamingReplyCard` summary to note untruncated `Subagent` prompts and summaries, reusable 1-line collapsed `Earlier steps (N)` `collapsible_panel`s, dual `<= 185`-tag & `<= 27 KB` JSON payload coalescing (folding completed root steps before active `running` `Subagent` steps without folding active panels), accurate custom tool headers (`send_message` steering/follow-up & `→ Orchestrator`, `subagent_status (all)`, and `web-access` query/URL summaries), and `workflow.showActivity: false` 4-line compact rolling live progress ticker + animated spinner mode (auto-clearing upon completion).
   - `feishu/cardkit-control-panels.md`: Note `Agent Activity` (`workflow.showActivity`) selector on `Global` and `Project Config Cards`.

### `spec/CONSTITUTION.md`

1. **`## 2. Architectural & Security Boundaries`**:
   - Update `config.jsonc` `workflow` summary from `workflow.{orchestrator,subagent,idleTimeoutMinutes,web} (web: { enabled?: boolean, provider?: string | string[] })` to `workflow.{orchestrator,subagent,showActivity,idleTimeoutMinutes,web} (showActivity?: boolean defaulting to true; web?: { enabled?: boolean }, with search provider routing configured solely in SPECOVO_HOME/web-search.json)`.
2. **`## 3. Conventions & Taste`**:
   - Under **`pi`-Style Hierarchical Quiescent `StreamingReplyCard`, `[ Stop ]` Interrupt & Structured TextFold Approvals**: Specify untruncated `Subagent` `prompt`/`Thinking`/`summary` by default, reusable 1-line collapsed `Earlier steps (N)` `collapsible_panel`s governed by `<= 185` tags and `<= 27,000` UTF-8 bytes (folding completed root `Orchestrator` blocks before `running` `Subagent` child steps and never folding active `running`/`streaming` panels), `workflow.showActivity === false` 4-line compact rolling live progress ticker + animated spinner mode (`… N earlier steps` + recent 1-line non-expandable `Thought` / `<tool> <args>` rows + bottom spinning active row at root and inside running `Subagent`s, auto-clearing on completion), top-left `Plan Points · <N>` / `Acceptance Checks · <N>` section subheadings below the lead divider and preserved TextFold folding/screenshots across all Approval Card states, lossless verbatim `Orchestrator ⇄ Subagent ⇄ Coder/Reviewer` technical feedback relay (`$SPECOVO_ARTIFACTS_DIR/<slug>/reviewer-report-r<N>.md`), and decoupled post-Acceptance `spec-sync` commit followed by user merge confirmation before merging onto `<target-branch>` and calling `specovo-bot finish`.

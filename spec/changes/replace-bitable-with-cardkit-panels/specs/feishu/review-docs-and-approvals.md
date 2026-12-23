# Delta: Align DM Approval Cards & Batch Comment Revisions with CardKit Dashboard (Zero Bitable Sync)

## MODIFIED Requirements

### 3-Tier Anti-Rubber-Stamp `Maintainer` DM Approval Cards & Sibling Card Lock

Upon pre-review completion, SpecOvO MUST send a CardKit JSON 2.0 (`"schema": "2.0"`) approval card via DM to every Project `Maintainer` (and refresh the project's pinned **Project Changes Dashboard Card** in-place), enforcing tier-specific anti-rubber-stamping rules (and NEVER nesting a `form` container inside a `collapsible_panel`):
- **`🟢 Routine`**: 1-sentence verdict + collapsed `collapsible_panel` listing all L1 decision headlines + Cloud Doc link + direct **`[ Approve ]`** and **`[ Request Changes ]`** buttons.
- **`🟡 Decision / Risk Confirmation Required`**: Amber warning header + uncollapsed Card 2.0 `checker` checkboxes for each flagged decision (`Global Updates`/new dependency, AI-supplied default/coding-time implicit decision, or `Not verified` boundary); backend TypeScript MUST block **`[ Approve ]`** until every `checker` item is ticked.
- **`🔴 Blocking Issue`**: Red alert header stating blocking findings + primary **`[ Reject with Reason ]`** button; overriding to approve MUST require secondary confirmation plus a mandatory non-empty override reason.
Once any verified `Maintainer` completes an approval or rejection from their DM card, SpecOvO MUST lock the gate, update all sibling `Maintainer` DM cards in-place to `"Handled by <Maintainer Name>: <Approved/Rejected>"`, and refresh the project's **Project Changes Dashboard Card**.

- **Scenario: Multi-maintainer sibling DM card lock updates sibling cards and Project Changes Dashboard Card**
  - **WHEN** `Maintainer` A approves Gate 1 from their DM card
  - **THEN** `Maintainer` B's DM card updates in-place immediately to `"Handled by Maintainer A: Approved"` with action buttons disabled, and the group's Project Changes Dashboard Card updates the task's stage in-place.

### Explicit Batch Revision via Native Cloud Docs Inline Selection Comments

SpecOvO MUST NOT auto-refresh or rewrite a review Cloud Doc while `Maintainer`s are actively adding comments. Only when a verified `Maintainer` triggers **`[ Request Changes ]`** from their DM approval card (with optional remark text) SHALL SpecOvO fetch and line-map unresolved document comments (`quote` + `reply_list` + `docToken`), route them to `Orchestrator` to revise canonical Git `changes/<slug>/` files (updating `changes/<slug>/` directly at Gate 1; at Gate 2, updating `changes/<slug>/` if requirements changed and running incremental `Coder`+`Reviewer` rework in the existing `Code worktree`), post replies and mark addressed comment threads solved, update the group sub-thread progress card and pinned Project Changes Dashboard Card, and push the next review round.

- **Scenario: Multiple inline selection comments processed in one batch**
  - **WHEN** a `Maintainer` highlights 3 passages in the Gate-1 Cloud Doc to leave inline comments and then clicks `[ Request Changes ]` on their DM approval card
  - **THEN** the Cloud Doc stays stable during reading, and upon `[ Request Changes ]` all 3 `quote` + `reply_list` items are processed in one batch, the matching Git `proposal.md` / `specs/**` files are updated, all 3 comments are replied to and marked solved, and Round 2 is published.

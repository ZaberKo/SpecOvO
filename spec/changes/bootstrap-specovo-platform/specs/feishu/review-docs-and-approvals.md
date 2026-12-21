# 1:1 `spec/` Cloud Docs Mirror, 3-Layer Risk-Asymmetric Folding & Anti-Rubber-Stamp Approvals

## Purpose & Scope

Owns per-project Feishu Cloud Docs (`docx`) synchronization of the Git `spec/` tree, single-page Gate-1 and Gate-2 review Cloud Docs authored/updated via `lark-cli docs` / `lark-cli drive` (with host SDK fallback when offline) using TextFold-inspired conclusion-first headings, `<callout>` summaries, `<img path="..."/>` `artifacts/` proof uploads, and 3-layer risk-asymmetric `TextStyle.folded` collapsing, 3-tier anti-rubber-stamp `Maintainer` DM approval card shells enforced by deterministic host `open_id` locks, and batch inline comment revisions via `lark-cli drive` (`+list-comments`, `+add-reply`, `+resolve-comment`). Excludes hosted live-preview web servers for target applications.

## Concepts & State

- **1:1 `spec/` Cloud Docs Tree**: Per-project Cloud Docs root folder mirroring `OVERVIEW`, `CONSTITUTION`, `specs/<domain>/<capability>`, and `changes/<change-slug>/` (moved to `changes/archive/<YYYY-MM-DD>-<change-slug>/` upon Gate-2 merge).
- **Gate Deliverables**:
  - *Gate 1 (Pre-Coding)*: Unified single-page `Spec` review Cloud Doc inlining `proposal.md` (`Why`, `Out of Scope`, `Global Updates`) and all delta `specs/**` clauses while keeping underlying Git `.md` files strictly canonical.
  - *Gate 2 (Pre-Merge Final Acceptance)*: Unified single-page verification report Cloud Doc generated from `Reviewer` (`spec-verify`) output, inlining per-scenario behavioral verification proofs, executable blast-radius safety proofs, input/output samples, any coding-time implicit decisions/unverified boundaries, and surviving screenshots captured under `projects/<id>/worktrees/<slug>/artifacts/` (zero hosted preview server and zero target-repo file pollution).
- **3 Anti-Rubber-Stamp Risk Tiers** (assigned strictly by the independent pre-review `Subagent`):
  - `🟢 Routine`: Direct one-tap approval allowed.
  - `🟡 Decision / Risk Confirmation Required`: Explicit per-decision checkbox sign-off mandatory before approval.
  - `🔴 Blocking Issue`: Primary action defaults to rejection; override requires secondary confirmation + explicit reason.

## Requirements & Scenarios

### 1:1 `spec/` Cloud Docs Tree Synchronization & Archive Lifecycle

SpecOvO MUST mirror each project's Git `spec/` hierarchy 1:1 into its dedicated Feishu Cloud Docs folder (`OVERVIEW`, `CONSTITUTION`, `specs/<domain>/<capability>`, and `changes/<change-slug>/`) and move the Cloud Docs `changes/<change-slug>/` entry into `changes/archive/` atomically when `spec-sync` archives the change on Gate-2 merge.

- **Scenario: Gate-2 acceptance updates living Cloud Docs and archives change folder**
  - **WHEN** a change modifying `specs/auth/session.md` and `CONSTITUTION.md` merges at Gate 2
  - **THEN** SpecOvO updates the mirrored `CONSTITUTION`, `OVERVIEW`, and `specs/auth/session` Cloud Docs and moves the change's Cloud Docs folder under `changes/archive/`.

### Single-Page Inlined Review Doc & 3-Layer Risk-Asymmetric `TextStyle.folded` Layout

For both Gate 1 and Gate 2, SpecOvO MUST preserve strict canonical Markdown headings in Git `spec/` files while rendering **1 unified single-page review Cloud Doc** per gate (inlining all delta `specs/**` or verification items so mobile reviewers never miss sub-documents) structured with native Feishu `docx` callouts and collapsible headings (`TextStyle.folded: boolean`, zero paraphrasing loss):
1. **Pinned Top Callout (Unfolded)**: States the 1-sentence goal, explicit **`Out of Scope`** items, and any **`Removed / Breaking Behaviors`**. At Gate 2, whenever `Orchestrator` committed post-Gate-1 `Spec` revisions to `changes/<slug>/` (via mid-run `steer` or Gate-2 rework), prepends an unfolded **`Spec Delta Since Gate 1`** summary (also surfaced as `🟡` `Maintainer` checkboxes). On **Revision Round >= 2**, prepends a pinned **`Revision Delta vs. Last Review`** mapping each prior rejection/inline comment to its exact fix while collapsing (`folded: true`) previously-reviewed untouched sections.
2. **L1 Decision-Statement Headings (Always Visible)**: Every item heading MUST state the concrete decision or verified outcome directly (never vague labels like `"Auth Module"`), prefixed with `🟡` (attention/new decision/unverified) or `🟢` (routine).
3. **L2 Rationale & Trade-Offs (Risk-Asymmetric Default)**: `🟡` headings MUST default to **`folded: false` (expanded)** so key trade-offs and coding-time implicit decisions are immediately visible; `🟢` headings MUST default to **`folded: true` (collapsed)**.
4. **L3 Verbatim Canonical `Spec` Clauses / Live Test Proofs (Default `folded: true`)**: Nested child collapsible headings containing the exact verbatim `SHALL/MUST` + `WHEN/THEN` clauses from Git `spec/` (Gate 1) or verbatim test inputs/outputs and uploaded test screenshots (Gate 2).

- **Scenario: Multi-capability change rendered on Round 1 and Round 2**
  - **WHEN** a change touches 2 `specs/` files with 1 `🟡` AI-assumed timeout rule and 4 `🟢` routine rules, and is later revised on Round 2 after 1 inline comment
  - **THEN** Round 1 renders all 5 items in 1 single-page Cloud Doc with only the `🟡` item's L2 expanded (`folded: false`) and all L3 verbatim blocks collapsed (`folded: true`); Round 2 pins the `Revision Delta` at the top and collapses all 4 untouched sections.

### 3-Tier Anti-Rubber-Stamp `Maintainer` DM Approval Cards & Sibling Card Lock

Upon pre-review completion, SpecOvO MUST send a CardKit JSON 2.0 (`"schema": "2.0"`) approval card via DM to every Project `Maintainer` (synced bidirectionally with `Changes Flow Table`), enforcing tier-specific anti-rubber-stamping rules (and NEVER nesting a `form` container inside a `collapsible_panel`):
- **`🟢 Routine`**: 1-sentence verdict + collapsed `collapsible_panel` listing all L1 decision headlines + Cloud Doc link + direct **`[ Approve ]`** and **`[ Request Changes ]`** buttons.
- **`🟡 Decision / Risk Confirmation Required`**: Amber warning header + uncollapsed Card 2.0 `checker` checkboxes for each flagged decision (`Global Updates`/new dependency, AI-supplied default/coding-time implicit decision, or `Not verified` boundary); backend TypeScript MUST block **`[ Approve ]`** until every `checker` item is ticked.
- **`🔴 Blocking Issue`**: Red alert header stating blocking findings + primary **`[ Reject with Reason ]`** button; overriding to approve MUST require secondary confirmation plus a mandatory non-empty override reason.
Once any verified `Maintainer` completes an approval or rejection (via DM card or `Changes Flow Table`), SpecOvO MUST lock the gate and update all sibling `Maintainer` DM cards in-place to `"Handled by <Maintainer Name>: <Approved/Rejected>"`.

- **Scenario: `🟡` approval attempt with unticked `checker` item blocked**
  - **WHEN** a Gate-2 card flags 2 `🟡` items (`1 coding-time retry decision` and `1 Not verified external webhook`) and a `Maintainer` ticks only 1 `checker` before tapping `[ Approve ]`
  - **THEN** backend TypeScript rejects the approval callback, prompts the `Maintainer` to confirm all flagged items first, and keeps the gate locked.
- **Scenario: Multi-maintainer sibling DM card lock prevents duplicate action**
  - **WHEN** `Maintainer` A approves Gate 1 from their DM card
  - **THEN** `Maintainer` B's DM card updates in-place immediately to `"Handled by Maintainer A: Approved"` with action buttons disabled, and `Changes Flow Table` reflects the approved state.

### Explicit Batch Revision via Native Cloud Docs Inline Selection Comments

SpecOvO MUST NOT auto-refresh or rewrite a review Cloud Doc while `Maintainer`s are actively adding comments. Only when a verified `Maintainer` triggers **`[ Request Changes ]`** (from DM card or `Changes Flow Table`, with optional remark text) SHALL `Orchestrator` read unresolved document comments via `lark-cli drive +list-comments` (or Drive comments API fallback), map each inline selection's `quote` + replies back to canonical Git `changes/<slug>/` files (updating `changes/<slug>/` directly at Gate 1; at Gate 2, updating `changes/<slug>/` if requirements changed and running incremental `Coder`+`Reviewer` rework in the existing `Code worktree`), reply in each comment thread and mark it solved via `lark-cli drive +add-reply` / `+resolve-comment`, update the group sub-thread progress card, and push the next review round.

- **Scenario: Multiple inline selection comments processed in one batch**
  - **WHEN** a `Maintainer` highlights 3 passages in the Gate-1 Cloud Doc to leave inline comments and then clicks `[ Request Changes ]`
  - **THEN** the Cloud Doc stays stable during reading, and upon `[ Request Changes ]` `Orchestrator` retrieves all 3 `quote` + `reply_list` items at once, updates the matching Git `proposal.md` / `specs/**` files, replies and marks all 3 comments solved, and publishes Round 2.

## UX & Taste Constraints

- Never paraphrase or strip edge-case conditions from L3 verbatim clauses; L1/L2 folding guides attention while L3 preserves 100% canonical fidelity.
- Never deploy or manage live target-app preview web servers; visual proof relies on `Reviewer` verification outputs and test-generated screenshots uploaded into the Gate-2 Cloud Doc.

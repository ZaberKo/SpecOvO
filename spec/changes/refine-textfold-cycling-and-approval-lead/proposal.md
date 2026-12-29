# Proposal: 3-Level Per-Item TextFold Cycling & Clean Natural Approval Card Lead

## Why

Clicking a numbered item on an in-thread TextFold Approval Card previously toggled a binary `openItems` set (`Points <-> Full`), and in Chinese reviews LLMs frequently join the 2nd and 3rd clauses (or long compound 1st sentences) with full-width semicolons (`；`) instead of periods (`。`), leaving items with only two `。`-terminated sentences (`Brief === Full`) so clicking still collapses to 2 states while `Points` becomes bloated. In addition, legacy `Out of scope:`, `Removed / Breaking:`, and `Revision:` metadata slots in workflow review prompts and CardKit rendering produce a mismatched `notation`-font sub-block (`approval_lead_meta` / `appr_rev_deltas`) and induce agents to mechanically dump `proposal.md`'s `## Out of Scope` onto Plan and Outcome Acceptance cards instead of writing a natural 1 to 2 sentence opening overview by engineering judgment.

## Affected Capabilities

- `feishu/review-docs-and-approvals.md` (modified)

## Out of Scope

- Framework UI chrome i18n (all CardKit buttons, badges, section subheadings, and footer hints remain English-only; localized prose applies strictly to agent-authored review Markdown and chat replies).
- Downgrading CardKit JSON 2.0 (`update_multi: true`) Approval Cards to 2-state `collapsible_panel` drawers or legacy Card JSON 1.0 (`update_multi: false` is prohibited by Feishu CardKit 2.0 `300302`, and `ephemeral/v1/send` is unsupported inside sub-threads).
- Modifying `proposal.md`'s `## Out of Scope` section inside `<worktree>/spec/changes/<slug>/proposal.md` or altering the functional `Blocking:` 2-step red-override gate.

## Global Updates

### `spec/OVERVIEW.md`

- **`## 2. Glossary` (`5-Verb Lifecycle & In-Thread TextFold Checkpoints`) & `## 3. Capability Map` (`feishu/review-docs-and-approvals.md`)**: Update `per-item click-to-unfold .local-open cards` to `per-item 3-level click cycling (Points -> Brief -> Full -> Points) with .local-open cards`.

### `spec/CONSTITUTION.md`

- **`## 3. Conventions & Taste` (`pi-Style Hierarchical Quiescent StreamingReplyCard, [ Stop ] Interrupt & Structured TextFold Approvals`)**: Update `per-item click-to-unfold .local-open rounded cards` to `per-item 3-level click cycling (Points -> Brief -> Full -> Points) with .local-open rounded cards`.

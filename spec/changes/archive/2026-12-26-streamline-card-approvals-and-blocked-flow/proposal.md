# Proposal: Streamline Card Approvals and Blocked-Workflow Thread Interaction

## Why

In-thread Approval Cards previously forced users to tick every `🟡` `checker` checkbox before clicking `[ Approve ]`, cluttered card footers with an inline `Request changes...` `<input>` + `[ Submit Changes ]` form (and a 3-step `Mandatory Override Reason` `<input>` + modal on `🔴` `blockingFindings`), while `Blocked` workflows posted a duplicate hardcoded English plain-text alert and fired an unconditional second automatic retry turn after any user thread message. This change replaces checkbox gating and inline card text inputs with numbered `1..N` `🟡` items, 1-click `[ Approve ]`, 2-step inline `🔴` button override, and natural thread messages with automatic Review Cloud Doc comment pickup, while unifying `Blocked` threads around the pinned `Workflow Card` and single-turn `Orchestrator` handling.

## Affected Capabilities

- `feishu/review-docs-and-approvals.md` (modified)
- `feishu/bot-and-thread-cards.md` (modified)
- `agents/orchestrator-and-subagents.md` (modified)

## Out of Scope

- Changing `GlobalConfigCard` / `ProjectConfigCard` parameter forms, `StreamingReplyCard` `[ Stop ]` controls, or `ReviewSubmissionSchema` JSON fields.
- Adding new npm dependencies or modifying `WorkflowStateSchema` required fields (retaining optional legacy `checkedDecisions` / `overrideReason` schema fields for backward-compatible state loading).

## Global Updates

### spec/OVERVIEW.md

- **`## 2. Glossary`**:
  - Update **Project Member (`Member`)**: replace `Approval Card [ Approve ] / 🟡 checkers / 🔴 blockingFindings override / [ Submit Changes ]` with `1-click Approval Card [ Approve ], 2-step inline 🔴 blockingFindings override, natural thread feedback (auto-attaching unresolved Review Doc comments), and conversational phase sign-offs`.
- **`## 3. Capability Map`**:
  - Update `agents/orchestrator-and-subagents.md`, `feishu/bot-and-thread-cards.md`, and `feishu/review-docs-and-approvals.md` blurbs to reflect numbered `1..N` `🟡` items with 1-click `[ Approve ]`, 2-step inline `🔴` override, thread-native feedback with automatic Review Cloud Doc inline-comment context pickup, and single-turn `Blocked` thread handling without duplicate plain-text alert bubbles.

### spec/CONSTITUTION.md

- **`## 2. Architectural & Security Boundaries` (`Clean 3-Role Deterministic RBAC`)**:
  - Under **Bound-Group Trusted Developers (`Maintainer` and `Member` equally)**: replace `Approval Card [ Approve ] / checkers / blockingFindings override / [ Submit Changes ]` with `1-click Approval Card [ Approve ], 2-step inline blockingFindings override, and thread-native change requests`.
- **`## 3. Conventions & Taste` (`pi-Style Hierarchical Quiescent StreamingReplyCard...`)**:
  - Clarify that Approval Cards expose zero inline feedback/override `<input>` forms or checkbox-unlock gates (1-click `[ Approve ]` or 2-step inline `🔴` `[ Override & Approve... ]` -> `[ Confirm Approve ]` / `[ Cancel ]`, with change requests handled directly via thread messages that best-effort attach unresolved Review Cloud Doc comments), and `Blocked` Workflow Cards post zero duplicate plain-text chat alert bubbles or post-turn automatic double-retry turns.

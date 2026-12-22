# 3-Tier Feishu Base (Bitable) Control Surfaces, Permissions & Bidirectional Sync

## Purpose & Scope

Owns provisioning, schema management, dual-lock role permission enforcement, and deterministic TypeScript bidirectional synchronization between SpecOvO's 3-tier local `.jsonc` files (`config.jsonc`, `project.jsonc`, `state/<slug>.jsonc`) and their 1:1 Feishu Base (Bitable) surfaces—with zero LLM involvement in config synchronization.

## Concepts & State

- **1:1 3-Tier Feishu Base Mapping**:
  1. **Tier 1 Global (`~/.specovo/config.jsonc`)** <-> **1 standalone single-sheet Feishu Base file (`SpecOvO Global Config`)**:
     - Contains strictly 1 sheet (`Global Agent Config`), accessible only to configured `globalAdmins` (reachable via Bot DM bottom menu or command).
     - Row 1 is the pinned `orchestrator` row (`id: "orchestrator"`, provider/engine, model, parameters); rows 2..N define named downstream CLI presets (`cc`, `cc-opus`, `codex`, `agy` with `cli`, `model`, `args`).
  2. **Tier 2 Project (`projects/<id>/project.jsonc`)** <-> **`Project Config Table`** (Sheet B inside that project's isolated `Project Control Base`):
     - Manages per-project `baseBranch`, default `coder` preset dropdown, and default `reviewer` preset dropdown (whose dropdown options auto-sync from Tier-1 `agents` keys).
  3. **Tier 3 Task (`projects/<id>/state/<slug>.jsonc`)** <-> **`Changes Flow Table`** (Sheet A inside that project's isolated `Project Control Base`):
     - 1 row = 1 change/task; exposes display columns (change title/thread link, requester, current stage, review Cloud Doc link, AI pre-review risk tier `🟢`/`🟡`/`🔴`, flagged decision summary) and control columns (`Approval Action`, `Approval Confirmation / Rejection Remark`, per-task `Coder` override dropdown, per-task `Reviewer` override dropdown, `Abandon / Close`, and `Maintainer`-only `One-Click Revert`).

## Requirements & Scenarios

### Single-Sheet Global Config Base & Per-Project Isolated Dual-Sheet Base

SpecOvO MUST keep project workspaces strictly isolated per Target Repository (no cross-project mixed task Base): 1 standalone single-sheet `SpecOvO Global Config` Base file for Tier 1 (`globalAdmins`-only), and 1 dedicated 2-sheet `Project Control Base` (`Changes Flow Table` + `Project Config Table`) per project with full operational control parity alongside `Maintainer` DM shortcut cards.

- **Scenario: Adding a new preset row in `SpecOvO Global Config` Base**
  - **WHEN** a Global Machine Admin adds row `cc-sonnet | claude | claude-sonnet-4-6 | --effort high` in the single-sheet `SpecOvO Global Config` Base
  - **THEN** deterministic TypeScript validates and writes `agents["cc-sonnet"]` to `~/.specovo/config.jsonc` and refreshes the `Coder` and `Reviewer` single-select dropdown options across every project's `Project Config Table` and `Changes Flow Table`.
- **Scenario: Attempting to delete or rename the pinned `orchestrator` row**
  - **WHEN** a user deletes or renames row 1 (`orchestrator`) in `SpecOvO Global Config`
  - **THEN** backend TypeScript rejects the mutation, restores the pinned `orchestrator` row from `config.jsonc`, and sends a validation notice.

### Dual-Lock Permission Enforcement Mapped to Feishu Group Roles

SpecOvO MUST enforce permissions on every `Project Control Base` through two redundant layers:
1. **Feishu Base Permission Rules** (provisioned automatically via Feishu OpenAPI and refreshed whenever Feishu group owner/admin/member events fire):
   - `Project Config Table`: Full edit for `Maintainer`s (`owner_id` + `chat_managers`), read-only for `Member`s.
   - `Changes Flow Table`: Globally readable by all project group members; `Maintainer`s have full edit access, while `Member`s are restricted to triggering `Abandon / Close` only on rows where `requesterId` matches their own Feishu ID.
2. **Backend TypeScript Operator Verification**: Every incoming Feishu Base record-edit event MUST verify the operator's Feishu ID against `project.jsonc` (`maintainers` / `requesterId`) or `config.jsonc` (`globalAdmins`) before applying state changes; unauthorized edits (including on Feishu plans lacking granular row/column Bitable locks) MUST be ignored, reverted to local `.jsonc` truth, and notified.

- **Scenario: Regular `Member` attempts to approve a task or edit another member's row in Bitable**
  - **WHEN** a non-`Maintainer` `Member` modifies `Approval Action` or edits another member's row in `Changes Flow Table`
  - **THEN** backend TypeScript detects the unauthorized operator ID, leaves local `.jsonc` unchanged, reverts the Bitable cell values immediately, and logs/notifies the rejection.

### Anti-Rubber-Stamp Guard on Bitable Approvals

To maintain strict parity with `🟡` / `🔴` DM approval cards, if a `Maintainer` sets `Approval Action` to `Approve` in `Changes Flow Table` on a task graded `🟡 Decision / Risk Confirmation Required` or `🔴 Blocking Issue` while leaving `Approval Confirmation / Rejection Remark` empty, backend TypeScript MUST reject the approval, revert `Approval Action` back to pending, and prompt the `Maintainer` via DM to either tick the DM card `checker` items or enter an explicit confirmation remark in the table.

- **Scenario: Bulk-approving a `🟡` row in Bitable without confirmation remark**
  - **WHEN** a `Maintainer` flips `Approval Action` to `Approve` on a `🟡` row in `Changes Flow Table` with an empty `Approval Confirmation / Rejection Remark` cell
  - **THEN** backend TypeScript blocks the gate unlock, resets `Approval Action` to pending, and nudges the `Maintainer` with the unconfirmed `🟡` checklist items.

### Deterministic Bidirectional `.jsonc` <-> Feishu Base Sync with Loop Suppression

All synchronization between local `.jsonc` files and Feishu Base tables MUST run in deterministic TypeScript code (zero LLM calls) with content-hash / revision fingerprinting so outbound pushes do not re-trigger inbound writes:
- **Feishu -> Local `.jsonc`**: Validate incoming Base edits with `typebox`; write atomically to `.jsonc` on pass, or revert Base cells and notify on schema failure.
- **Local `.jsonc` -> Feishu**: Watch `config.jsonc`, `projects/*/project.jsonc`, and `projects/*/state/*.jsonc` via debounced `fs.watch` (plus startup reconciliation), pushing valid local edits directly to the corresponding Feishu Base rows.

- **Scenario: Direct local edit to `project.jsonc` syncs to Feishu without echo loop**
  - **WHEN** an operator edits `defaults.reviewer` in `projects/order-svc/project.jsonc` on disk
  - **THEN** the `fs.watch` handler validates the file with `typebox`, updates `Project Config Table` in Feishu once, and suppresses the resulting Feishu webhook echo via hash fingerprinting.

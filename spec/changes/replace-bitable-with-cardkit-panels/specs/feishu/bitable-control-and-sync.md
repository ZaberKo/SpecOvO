# Delta: Retire Feishu Base (Bitable) Control Surfaces & Sync Engine

## REMOVED Requirements

### Symmetric 4-Role Global & Project Config Tables + Compact Per-Task `Coder`/`Reviewer` Overrides

Retired. Replaced by native in-chat CardKit 2.0 Global/Project Config Cards and the Project Changes Dashboard Card in `feishu/cardkit-control-panels.md`.

### Dual-Lock Permission Enforcement Mapped to Feishu Group Roles

Retired. Replaced by deterministic backend `operator.open_id` verification on CardKit 2.0 `card.action.trigger` callbacks (working identically across Free, Business, and Enterprise Feishu editions).

### Anti-Rubber-Stamp Guard on Bitable Approvals

Retired. Gate approvals settle exclusively through 3-tier anti-rubber-stamp Maintainer DM approval cards (`feishu/review-docs-and-approvals.md`), launched directly from pre-review dispatch or the Project Changes Dashboard Card.

### Deterministic Bidirectional `.jsonc` <-> Feishu Base Sync with Loop Suppression

Retired. Configuration and task state remain local-first in `.jsonc` files read directly on demand by CardKit 2.0 panel builders and mutated atomically on verified `card.action.trigger` callbacks.

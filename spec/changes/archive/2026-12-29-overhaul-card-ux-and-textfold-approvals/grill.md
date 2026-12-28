# Grill — Card UX Overhaul: Authentic TextFold In-Place Folding, Retire Review Doc & Ephemeral Config Card

## Seed Intent

Overhaul SpecOvO's Feishu CardKit 2.0 surfaces to retire `Review Doc` Cloud Docs, deliver `Project Config Card` as a per-user ephemeral card (`disabled: true` for ordinary `Member`s), clean up Dashboard borders/pills, and align `ApprovalCard` 1:1 with the reference `./tmp/textfold` (`plugins/textfold` point-first Markdown + `reader.js`/`reader.css` default-`Points`, borderless folded rows, `.local-open` click-to-unfold per-paragraph cards, and global `Points · Brief · Full` zoom).

## Settled Decisions

- **Zero Legacy Compatibility Shims**: Drop old `takeaway` / `key` / `full` / `tier` JSON schema fields completely without backward-compatibility shims.
- **Per-User Ephemeral Project Config Card & `disabled: true` Read-Only Controls (`[ Config ]` on Pinned Dashboard Card)**:
  - Clicking `[ Config ]` on a bound group's pinned Project Workflows Dashboard Card SHALL send a per-user **Ephemeral Card** (`POST /open-apis/ephemeral/v1/send`, displaying Feishu's *"Only visible to you"* notice with zero main-group spam, auto-deleting any prior unclosed ephemeral Config Card for that user via `POST /open-apis/ephemeral/v1/delete`, and deleting cleanly on `[ Close ]`).
  - For `Maintainer`s (and `Global Admin` when `!project.initialized`), form dropdowns/inputs and `[ Save ]` / `[ Reset ]` render interactive and editable; for ordinary `Member`s, all `select_static` and `input` controls render natively grayed out (`"disabled": true`) with `[ Save ]` / `[ Reset ]` omitted.
- **Dashboard Row Border Palette**:
  - `ProjectDashboardCard` workflow row containers SHALL use quiet `grey` borders for all normal and awaiting-review (`plan_review`, `outcome_review`) workflows, reserving `red` borders strictly for `blocked` workflows and active 2-step `Confirm Abandon` / `Confirm Revert` states (dropping `border_color: "orange"`).
- **`[GLOBAL]` Completely Retire Per-Round `Review Doc` Cloud Docs**:
  - Remove `Review Doc` Cloud Doc creation (`publishSinglePageReviewDoc`), inline `Review Doc` comment polling (`CloudDocBatchCommentsClient` / `[System Context — Unresolved Review Cloud Doc Comments]`), and all `[ Review Doc ]` buttons/links across `ApprovalCard`, `ProjectDashboardCard`, `ThreadProgressCard`, `MergedDeliveryCard`, and the HTML5 `Project Board` Cloud Doc.

- **Authentic `./tmp/textfold` 1:1 `ApprovalCard` Redesign & Point-First Markdown Input (Zero Legacy Compatibility Shims)**:
  - **Point-first Markdown authoring (`specovo-bot card approval --phase <plan|acceptance> --file <md-path>`)**: `Orchestrator` writes human-readable point-first Markdown (`# <Title>` or optional YAML frontmatter metadata + opening goal paragraph + `1..N` numbered items where `1st sentence = standalone point`, `2nd sentence = reason/trade-off`, `3rd+ sentences = concrete behavior/verification details`, optional inline fenced code snippets and `![caption](path)` verification screenshots under `$SPECOVO_ARTIFACTS_DIR`, with zero `id` / `confirm` / `tier` / `takeaway-key-full` JSON fields and zero `MUST/MUST NOT` spec legalese).
  - **`reader.js` + `reader.css` visual & interaction model in CardKit 2.0**:
    - Default global zoom level = **`Points`** (`[ Points ] [ Brief ] [ Full ]` top-bar switch resets per-item `localOpen` overrides, matching `reader.js:1071`);
    - Folded unopened items render **borderless** (`interactive_container` with `has_border: false`, showing `1. <1st sentence> …` at `Points`, or `1. **<1st sentence>** <2nd sentence> …` at `Brief`);
    - Clicking any individual item (`toggleUnit`, `reader.js:1892`) toggles that item in-place to `Full` inside a `.local-open` rounded bordered card (`has_border: true, border_color: "grey", corner_radius: "8px"`, bold 1st lead sentence followed seamlessly in the same paragraph by remaining text plus any fenced code or uploaded `img` screenshots), supporting multiple items open simultaneously (and omitting item click callbacks at global `Full` so text can be freely selected/copied).

## Open Frontier

None — all decisions converged and approved for end-to-end execution.

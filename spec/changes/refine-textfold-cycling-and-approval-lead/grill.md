# Grill: 3-Level Per-Item TextFold Cycling & Natural Approval Card Lead Prose

## Seed Intent

Make per-item clicks on in-thread TextFold Approval Cards cycle across all 3 TextFold levels (`Points -> Brief -> Full -> Points`) instead of binary 2-state toggling, and retire rigid `Out of scope` / `Removed / Breaking` / `Revision` card metadata blocks and prompt template slots so the opening 1 to 2 sentence summary is written naturally by agent judgment.

## Settled Decisions

- `[GLOBAL]` **Per-Item 3-Level TextFold Click Cycle (`Points -> Brief -> Full -> Points`)**:
  - Replace binary `openItems` (`Set<number>`) with per-item level overrides (`itemLevels`: `Record<number, "points" | "brief" | "full">`, while accepting legacy `openItems` arrays on existing cards as `"full"` overrides) so clicking any foldable item cycles deterministically through **`Points -> Brief -> Full -> Points`** across all global zoom levels (`Points`, `Brief`, and `Full`), both before and after `Approved` / `Closed` / `Superseded` resolution.
  - Auto-skip duplicate visual levels on short items: 1-sentence items without code or screenshots (`hasMoreFromPoints === false`) have only one visual state and omit click toggle callbacks; 2-sentence items without 3rd+ sentences, code blocks, or screenshots (`hasMoreFromPoints === true && hasMoreFromBrief === false`) have identical `Brief` and `Full` content, so clicking at `Points` advances straight to `Full` and clicking again wraps back to `Points` without a dead no-op click.
  - Frame an item in a `.local-open` rounded grey-bordered container (`has_border: true, border_color: "grey"`) whenever its effective level is unfolded further than the active global `zoomLevel` (`effectiveRank > globalRank`, matching upstream `textfold` `L > level`), and render borderless rows otherwise. Clicking any global `[ Points | Brief | Full ]` button sets `zoomLevel` and clears all per-item overrides.
- **Keep CardKit JSON 2.0 Shared In-Place TextFold (`update_multi: true`)**:
  - Retain native CardKit JSON 2.0 (`update_multi: true`, resetting back to `Points` on `[ Approve ]` or stage advance) rather than downgrading Approval Cards to 2-state `collapsible_panel` drawers or legacy Card JSON 1.0, honoring Feishu's platform constraint (`300302` forbids `update_multi: false` on JSON 2.0 and `ephemeral/v1/send` does not support thread replies).
- **Retire `Out of scope` / `Removed / Breaking` / `Revision` Card Sub-Blocks & Rigid Prompt Slots**:
  - Remove the `notation`-font `approval_lead_meta` (`Out of scope: ...`, `Removed / Breaking: ...`) and `appr_rev_deltas` (`Revision (R<N>): ...`) blocks from Approval Card rendering (`src/feishu/cards/approval/view.ts`), keeping the card lead clean: `# <Title>` + `` `<slug>` `` and a single normal-font 1 to 2 sentence opening overview paragraph (followed by `hr`, the `red`-bordered container strictly when functional `Blocking:` findings exist, and the `Plan Points · <N>` / `Acceptance Checks · <N>` subheading + `1..N` foldable items).
  - Remove `Out of scope:`, `Removed / Breaking:`, and `Revision:` template slots and mentions from `src/agents/prompts.ts` and `skills/workflow/{feishu-control,spec-plan,spec-verify}/SKILL.md` (while keeping `proposal.md`'s `## Out of Scope` in Git untouched). Do **not** prompt the agent to explicitly list out-of-scope items in the opening paragraph; instruct only a concise 1 to 2 sentence opening summary of what the plan or outcome achieves, leaving it to the agent's own engineering judgment whether any scope boundary is naturally worth mentioning in prose or as one of the `1..N` items.
  - Keep `parseReviewMarkdown` tolerant of legacy `outOfScope` / `removedOrBreaking` / `revisionDeltas` frontmatter or lines in already-persisted `review-*-r*.md` snapshots on disk (silently ignoring them rather than throwing) so existing live Feishu Approval Cards self-heal cleanly on the next click.

## Open Frontier

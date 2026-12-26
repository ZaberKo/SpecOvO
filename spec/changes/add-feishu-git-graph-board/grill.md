# Grill: Interactive Project Git Graph & Workflow Progress Panel

## Seed Intent

Provide a Linear-grade, real-time dynamic **Workflow-Aware Git Graph** and project progress panel inside Feishu — **with zero public IP, zero inbound HTTP port, zero tunnel/Tailscale dependency on the SpecOvO host, and full compatibility with Feishu Free Edition** — embedded directly at the top of each project group's `chat_tab` **Project Board Cloud Doc** via a Feishu Cloud Doc Custom Add-on (`Docs Add-on`).

## Settled Decisions

- **Interactive Web Surface Over Static Images**: Reject static rasterized SVG/PNG images; build a genuinely interactive, Linear-grade web UI with rich human-computer interaction (branch/workflow filtering, instant search, hover lineage highlighting, collapsible workflow commit capsules, and a slide-over detail drawer).
- **Zero Public Network / Inbound Server Dependency**: `[GLOBAL]` Preserve `spec/CONSTITUTION.md`'s zero-inbound-server invariant — the Linux host exposes zero HTTP/WebSocket ports and requires no public IP, SSL domain, or Tailscale/LAN client reachability; frontend assets are packaged for Feishu's official `Docs Add-on` CDN (`@lark-opdev/block-docs-addon-api`), while `SpecovoDaemon` pushes updates outbound via Feishu `docx` OpenAPI.
- **Feishu Free-Edition Compatibility & Zero-Polling Quota Discipline**: Must work on Feishu Free Edition (Starter, 10,000 OpenAPI calls/month ceiling) without paid membership features by using event-driven `.git/refs` + `worktrees/` `fs.watch` triggers, trailing debounce coalescing, SHA-256 content-hash deduplication (`0` API calls when idle/unchanged), and single-call in-place `docx.documentBlock.patch` (`update_text_elements`) updates on a co-located folded data block so the `add_ons` iframe never flickers or unmounts.
- **Unified Top `Project Board` Cloud Doc Placement with Graceful Fallback**: Embed the interactive Git Graph `add_ons` block (`block_type: 40`) directly at the top of the existing `chat_tab`-mounted **Project Board Cloud Doc** (`[ Board ↗ ]`) whenever `gitGraphAddonComponentTypeId` (`blk_...`) is configured in `feishu.jsonc`, degrading cleanly to the existing text-based Project Board Cloud Doc when unconfigured.
- **Workflow-Aware Git Topology & Merge-Decision Signals**: Overlay SpecOvO workflow commit anchors (`codeBaseRef`, `codeBaseSha`, live `worktrees/<slug>` `HEAD`, `codeCommitSha`, `revertCodeCommitSha`, `tasks.md` progress, and 5-Verb stage) onto the repository's real Git DAG (all local and `origin/*` branches), grouping merged `[codeBaseSha .. codeCommitSha]` spans into expandable workflow capsules and computing read-only `+ahead / -behind`, `git merge-tree` conflict file previews, and sibling worktree file-overlap warnings without leaking host filesystem paths.

## Open Frontier

(None — converged and approved for planning and `/swarm` implementation.)

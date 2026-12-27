# Grill: All-in-One Linear HTML5 Project Board & Macro Workflow Git Graph

## Seed Intent

Provide a Linear-grade, zero-config **All-in-One Project Board & Macro Workflow Git Graph** inside Feishu — **with zero public IP, zero inbound HTTP port, zero tunnel/Tailscale dependency on the SpecOvO host, and frugal Feishu Free-Edition quota usage** — unifying workflow progress (`Needs Decision`, `Active`, `History`) and macro branch/merge topology into a single self-contained HTML5 web app embedded directly in each project group's `chat_tab` **Project Board Cloud Doc**.

## Settled Decisions

- **All-in-One HTML5 Project Board (Zero Native Docx Hybrid Clutter)**: Replace the old native Docx `Project Board` prose (`🎁` `Callout`, raw `ou_...` OpenIDs, empty `Awaiting Approval (0)` headings, and ragged bullet lists) completely rather than mixing native Docx tables with an embedded widget. By default, the `Project Board` Cloud Doc body contains **strictly 1 root block**: Feishu's universal built-in first-party `<html5-block>` (`block_type: 40`, `component_type_id: "blk_6358a421bca0001c190a9805"`, `<= 500 KB`, zero `opdev` setup, zero app review), unifying `Topology`, `Board` (workflows), and `Branches` inside one cohesive Linear-grade web application (preserving optional custom `gitGraphAddonComponentTypeId` override in `feishu.jsonc`).
- **Zero Public Network / Inbound Server Dependency**: `[GLOBAL]` Preserve `spec/CONSTITUTION.md`'s zero-inbound-server invariant — the Linux host exposes zero HTTP/WebSocket ports and requires no public IP, SSL domain, or Tailscale/LAN client reachability; `SpecovoDaemon` pushes self-contained single-file HTML snapshots outbound via Feishu `docx` OpenAPI while open Feishu clients receive updates over Feishu Cloud Docs' native collaborative channel.
- **Workflow-State-Driven Sync Cadence (Frugal Feishu Free-Edition Quota Discipline)**: Do **not** run background `fs.watch` pushes on `.git` / `worktrees/` during intermediate AI coding commits (protecting Feishu Free Edition's `10,000` OpenAPI calls/month ceiling). Push updates to the Project Board Cloud Doc strictly on **every workflow state update** (`Grill`, `Plan Review`, `Apply`, `Verify`, `Acceptance`, `Sync`, `Merged`, `Abandoned`, `Reverted`, `Blocked`) plus manual **`[ Refresh ]`** clicks on the pinned Dashboard Card, guarded by canonical SHA-256 `boardDataHash` deduplication (`0` write calls when unchanged).
- **Macro Project Progress Over AI Micro-Commit Noise**: Focus the visual hierarchy on human decision-making: collapse merged workflows `[codeBaseSha .. codeCommitSha]` into single macro workflow nodes on trunk by default, render 1 macro branch node per active workflow showing fork point, stage, `+ahead / -behind` divergence against target branch, and read-only `git merge-tree` conflict / sibling-overlap status (hiding noisy intermediate AI commits and `tasks.md` micro-checklists from the primary canvas), and resolve Feishu `ou_...` OpenIDs to human display names (e.g. `Zaber`) via cached group member lookup.

## Open Frontier

(None — converged and approved for `/swarm` Neon implementation.)

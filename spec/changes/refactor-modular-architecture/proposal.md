# Proposal: Refactor Modular Architecture Across Core, Feishu, Agents, and Workflow Layers

## Why

Several core platform modules (`store.ts`, `bwrap-sandbox.ts`, `setup.ts`, `doctor.ts`, `streaming-card.ts`, `config-card.ts`, `approval-card.ts`, `dashboard-card.ts`, `progress-card.ts`, `router.ts`, `review-renderer.ts`, `orchestrator.ts`, `herdr-runtime.ts`, `subagents.ts`, `gate-workflow.ts`, `bot-control.ts`, and `feishu-assistant.ts`) have grown into multi-thousand-line God-files with duplicated cross-layer helpers, inverted layer imports (`agents -> feishu/cards`, `cli -> agents/herdr-runtime`), and dead transitional shims. This refactoring decomposes oversized modules into cohesive single-responsibility units, establishes downward-only cross-layer primitives in `src/storage/` and `src/feishu/`, hardens symlink, atomic-write, and sandbox invariants, and retires verified zero-caller dead code without altering external behavior.

## Affected Capabilities

None

## Out of Scope

- Zero behavioral changes: user-facing runtime behavior, CLI flags, Feishu CardKit 2.0 payloads, Cloud Doc layouts, RBAC enforcement, and persisted `.jsonc` / durable journal schemas remain unchanged.
- Zero new npm dependencies: no production or development packages outside `spec/CONSTITUTION.md` are added.
- 100% public barrel compatibility: all public barrel entrypoints (`src/index.ts`, `src/storage/index.ts`, `src/execution/index.ts`, `src/feishu/index.ts`, `src/agents/index.ts`, `src/workflow/index.ts`, `src/cli/index.ts`) remain backward-compatible.

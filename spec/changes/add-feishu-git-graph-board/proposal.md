## Why

Group members discussing branch and merge decisions in Feishu threads currently lack visibility into the repository's real Git branches (`main`, `dev`, `origin/*`), where active SpecOvO workflow worktrees forked (`codeBaseSha`), how far target branches have moved (`ahead/behind`), and whether merging will conflict. Embedding a Linear-grade interactive **Workflow-Aware Git Graph** as a Feishu Cloud Doc Custom Add-on (`Docs Add-on`, `block_type: 40`) at the top of the existing `chat_tab` **Project Board Cloud Doc** — backed by event-driven, hash-deduplicated, in-place `docx` data-block sync — delivers live interactive topology and merge-readiness inspection on Feishu Free Edition with zero inbound server ports or public network dependencies.

## Affected Capabilities

- `storage/config-and-state.md`
- `feishu/cardkit-control-panels.md`

## Out of Scope

- Exposing any inbound HTTP/WebSocket server port, public IP/domain, reverse proxy, or Tailscale/LAN endpoint on the SpecOvO host.
- Triggering destructive Git mutations (merges, resets, branch deletions) directly from the read-only Docs Add-on UI (all repository mutations remain governed by thread `Orchestrator` turns and deterministic `CardKit 2.0` RBAC callbacks).
- Feishu Bitable plugins, Mini Programs (`Gadget`), or paid-tier-only Feishu OpenAPI capabilities.

## Global Updates

- **`spec/CONSTITUTION.md` §1 (`Tech Stack & Dependency Allowlist`)**:
  - Add `@lark-opdev/block-docs-addon-api` to **Approved Development Dependencies** solely for building the self-contained static Feishu Cloud Doc Add-on bundle (`dist/addons/feishu-git-graph/`, uploaded once to Feishu's official Docs Add-on CDN via `opdev upload`), while keeping `zero custom HTTP/H5 web servers` strictly intact on the SpecOvO Linux host.
- **`spec/CONSTITUTION.md` §2 & §3 (`Decoupled SPECOVO_HOME Runtime` & `Single Canonical Pinned Project Board`)**:
  - Document optional `gitGraphAddonComponentTypeId` (`blk_...`) in `0600` `~/.specovo/feishu.jsonc` and optional persisted `boardAddonBlockId`, `boardDataBlockId`, and `boardDataHash` in `projects/<project>/project.jsonc`, enabling the `chat_tab`-mounted **Project Board Cloud Doc** to embed the Linear-grade interactive **Workflow-Aware Git Graph** `add_ons` block (`block_type: 40`) paired with a folded `SPECOVO_GIT_GRAPH_DATA_V1` `docx` data block updated in-place via event-driven, debounced, SHA-256-deduplicated `documentBlock.patch` calls (zero polling, zero host-path disclosure, graceful fallback when unconfigured).
- **`spec/OVERVIEW.md` (`## 1. Mission & Positioning`, `## 2. Glossary`, & `## 3. Capability Map`)**:
  - Update `Project Board Cloud Doc`, `storage/config-and-state.md`, and `feishu/cardkit-control-panels.md` summaries to reflect the zero-public-IP interactive **Workflow-Aware Git Graph** Docs Add-on and live event-driven `docx` data-block synchronization.

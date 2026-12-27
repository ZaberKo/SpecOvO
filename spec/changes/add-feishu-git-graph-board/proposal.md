## Why

Group members discussing branch and merge decisions in Feishu threads lacked visibility into the repository's real Git branches (`main`, `dev`, `origin/*`), where active SpecOvO workflow branches forked (`codeBaseSha`), how far target branches moved (`ahead/behind`), and whether merging would conflict — while the existing native-prose `Project Board` Cloud Doc rendered ugly `🎁` `Callout` banners, raw `ou_...` OpenIDs, empty `Awaiting Approval (0)` headings, and unstructured bullet lists. Replacing the fragmented native Docx blocks with a zero-config, All-in-One Linear-grade HTML5 **Project Board & Macro Workflow Git Graph** (`block_type: 40`, Feishu built-in `blk_6358a421bca0001c190a9805`, `<= 500 KB`) synced automatically on every **workflow state transition** (and manual Dashboard `[ Refresh ]`) — without background `.git` polling or noisy AI intermediate commit pushes — gives teams a clean macro view of project progress, branch divergence, and merge readiness out of the box on Feishu Free Edition with zero `opdev` setup and zero inbound server ports.

## Affected Capabilities

- `storage/config-and-state.md`
- `feishu/cardkit-control-panels.md`

## Out of Scope

- Exposing any inbound HTTP/WebSocket server port, public IP/domain, reverse proxy, or Tailscale/LAN endpoint on the SpecOvO host.
- High-frequency `.git` / `worktrees/` `fs.watch` pushes on intermediate AI coding commits (intentionally excluded to conserve Feishu Free-Edition monthly OpenAPI quota and keep the board focused on macro workflow transitions).
- Triggering destructive Git mutations (merges, resets, branch deletions) directly from the read-only embedded HTML5 UI (all repository mutations remain governed by thread `Orchestrator` turns and deterministic `CardKit 2.0` RBAC callbacks).
- Feishu Bitable plugins, Mini Programs (`Gadget`), or paid-tier-only Feishu OpenAPI capabilities.

## Global Updates

- **`spec/CONSTITUTION.md` §1 (`Tech Stack & Dependency Allowlist`)**:
  - Add `svelte` (Svelte 5), `@sveltejs/vite-plugin-svelte`, `tailwindcss` (Tailwind CSS v4), `@tailwindcss/vite`, `vite`, and `@lark-opdev/block-docs-addon-api` to **Approved Development Dependencies** solely for building the static minified Feishu Cloud Doc Project Board & Git Graph frontend bundle (`dist/addons/feishu-git-graph/`), while keeping `zero custom HTTP/H5 web servers` strictly intact on the SpecOvO Linux host.
- **`spec/CONSTITUTION.md` §2 & §3 (`Decoupled SPECOVO_HOME Runtime` & `Single Canonical Pinned Project Board`)**:
  - Document optional `gitGraphAddonComponentTypeId` (`blk_...`) in `0600` `~/.specovo/feishu.jsonc` and optional persisted `boardAddonBlockId`, `boardDataBlockId`, and `boardDataHash` in `projects/<project>/project.jsonc`, enabling the `chat_tab`-mounted **Project Board Cloud Doc** to render as a single All-in-One Linear-grade HTML5 application out of the box via Feishu's built-in HTML5 block (`blk_6358a421bca0001c190a9805`, single-file `<= 480 KB` HTML with SHA-256 `script-src` CSP, host-compatible `style-src 'unsafe-inline'` + self-healing CSS fallback, and `\u003c`-escaped JSON snapshot, or custom `gitGraphAddonComponentTypeId` + folded `SPECOVO_GIT_GRAPH_DATA_V1` `docx` data block when configured), updated strictly on workflow state transitions and manual `[ Refresh ]` with SHA-256 hash deduplication and zero host-path disclosure.
- **`spec/OVERVIEW.md` (`## 1. Mission & Positioning`, `## 2. Glossary`, & `## 3. Capability Map`)**:
  - Update `Project Board Cloud Doc`, `storage/config-and-state.md`, and `feishu/cardkit-control-panels.md` summaries to reflect the zero-config All-in-One Linear HTML5 **Project Board & Macro Workflow Git Graph** synced on workflow state updates.

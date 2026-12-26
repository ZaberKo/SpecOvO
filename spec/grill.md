# Grill Session: Reusable `pi-durable` Web Access via `pi-web-access` Host-Neutral Core

## Seed Intent

Equip `@earendil-works/pi-durable` sessions (`Orchestrator` and `Subagent`) with multi-model / multi-provider web search and web content fetching by wrapping `pi-web-access`'s host-neutral `WebToolCore` (`web-tool-core.ts`) inside an in-repo `pi-durable` `Extension`, placing configuration and secrets cleanly inside `SPECOVO_HOME` with zero standalone plugin repository overhead. (Note: the Feishu interactive web Git Graph panel will be grilled separately as the next standalone change.)

## Settled Decisions

- **No Separate Plugin Repository Needed**: Reuse `pi-web-access` directly via a thin in-repo `pi-durable` `Extension` adapter (`src/agents/web-access/`) over `pi-web-access`'s host-neutral `createWebToolCore` (`web-tool-core.ts`), pre-bundling the host-neutral core during `pnpm build` so Node 26 runs pure ESM without pulling `@earendil-works/pi-coding-agent` or `@earendil-works/pi-tui` at runtime.
- **`[GLOBAL]` Production Dependency Allowlist (`spec/CONSTITUTION.md` §1)**: Add `pi-web-access` to Approved Production Dependencies (used strictly as an in-process library via `WebToolCore`, with zero standalone MCP server daemons).
- **`[GLOBAL]` Actor Tool Surface, Model-Auth Bridging & Native Upstream `auto` Behavior (`spec/OVERVIEW.md`, `spec/CONSTITUTION.md` §2)**: Register `pi-web-access`'s 4 retrieval tools (`web_search`, `fetch_content`, `get_search_content`, `source_check`) on bound-project `Orchestrator` and `Subagent` sessions (when `workflow.web.enabled !== false`, omitted from DM and pre-init unbound group sessions), bridging `pi-durable`'s active model and SpecOvO's `auth.json` + effective `.env` credentials into `WebToolCore`'s `extensionContext.modelRegistry`. Preserve `pi-web-access`'s native upstream `auto` routing and `searchRouting` semantics as-is without inventing a custom SpecOvO routing table.
- **`[GLOBAL]` Host Security & `SPECOVO_HOME` Isolation (`spec/CONSTITUTION.md` §2)**: Isolate `pi-web-access` configuration inside `SPECOVO_HOME` (never reading or writing `~/.pi/`), enforce `http://` and `https://`-only targets at the `fetch_content` boundary (rejecting local host file/PDF/video paths), keep browser-cookie scraping disabled, and disable unsandboxed host `git clone` (`githubClone.enabled: false` by default, using HTTP/API extraction) while keeping `pi-web-access` SSRF protection active.
- **Symmetric Config & Secret Placement**: Add lightweight symmetric `workflow.web` (`enabled?: boolean` defaulting to `true`, optional `provider?: string | string[]` default override) to global `~/.specovo/config.jsonc` and per-project `projects/<project>/config.jsonc`; support optional `0600` `~/.specovo/web-search.json` (guarded by `assertNoEmbeddedSecrets`, accepting `"$ENV_VAR"` references) for advanced `pi-web-access` routing while keeping all raw API keys exclusively in `0600` `~/.specovo/.env`.

## Open Frontier

- None.

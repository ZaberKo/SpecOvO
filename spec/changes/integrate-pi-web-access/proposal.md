## Why

`@earendil-works/pi-durable` ships only local `read`, `write`, `edit`, and `bash` tools, leaving `Orchestrator` and `Subagent` sessions without built-in web search or URL content extraction during technical reconnaissance and specification research. Wrapping `pi-web-access`'s host-neutral `WebToolCore` (`web-tool-core.ts`) as an in-repo `pi-durable` `Extension` gives bound-project `Orchestrator` and `Subagent` sessions immediate access to 25+ model-native and standalone search/extraction backends (reusing `pi-ai` model logins and `.env` secrets with native upstream `auto` routing) while isolating configuration inside `SPECOVO_HOME` and preserving host security boundaries.

## Affected Capabilities

- `storage/config-and-state.md`
- `agents/orchestrator-and-subagents.md`

## Out of Scope

- Creating or publishing a separate external `pi-durable` plugin repository or npm package.
- Running `pi-web-access` as a standalone MCP server process (`pi-web-access-mcp`) or enabling interactive TUI curator/browser windows.
- Custom SpecOvO search-provider fallback ordering that diverges from upstream `pi-web-access` `auto` and `searchRouting` behavior.
- Adding web retrieval tools to Bot DM or pre-init unbound group sessions, or building the Feishu interactive web Git Graph panel (tracked as a separate follow-up change).

## Global Updates

- **`spec/CONSTITUTION.md` §1 (`Tech Stack & Dependency Allowlist`)**:
  - Add `pi-web-access` to **Approved Production Dependencies**, used strictly in-process via its host-neutral `WebToolCore` (`web-tool-core.ts`, pre-bundled to pure ESM during `pnpm build` without `@earendil-works/pi-coding-agent` or `@earendil-works/pi-tui` runtime dependencies, and with zero MCP server processes).
- **`spec/CONSTITUTION.md` §2 (`Architectural & Security Boundaries`)**:
  - Under `Decoupled SPECOVO_HOME Runtime`: add optional `0600` `~/.specovo/web-search.json` (comment-tolerant, guarded against raw secret literals and `!command` shell credential execution, accepting `"$ENV_VAR"` references resolved from `0600` `~/.specovo/.env`) and managed `0700` `~/.specovo/run/web-access/` (`0600` effective `web-search.json`, masked inside `bwrap` and isolating `PI_CODING_AGENT_DIR` so `~/.pi/` is never read or mutated by web tools), plus symmetric `workflow.web` (`enabled?: boolean`, `provider?: string | string[]`) in global and project `config.jsonc`.
  - Under `Unshackled Personal-Agent Hierarchy`: document that bound-project `Orchestrator` and `Subagent` sessions (excluding Bot DM and pre-init unbound sessions) mount the in-repo `pi-durable` Web Access `Extension` (`web_search`, `fetch_content`, `get_search_content`, `source_check`) when `workflow.web.enabled !== false`, bridging `pi-ai` `Models` credentials into `WebToolCore` with upstream `auto` routing, enforcing `http://`/`https://`-only `fetch_content` targets (blocking local host file/PDF/video paths), and disabling browser-cookie scraping and unsandboxed host `git clone`.
- **`spec/OVERVIEW.md` (`## 2. Glossary` & `## 3. Capability Map`)**:
  - Update `Orchestrator`, `Subagent`, `storage/config-and-state.md`, and `agents/orchestrator-and-subagents.md` summaries to reflect symmetric `workflow.web` + optional `web-search.json` configuration and the 4 `pi-web-access`-backed web retrieval tools on bound-project `Orchestrator` and `Subagent` sessions.

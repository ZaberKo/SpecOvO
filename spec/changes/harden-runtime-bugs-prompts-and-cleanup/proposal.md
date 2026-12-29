# Proposal: Harden Verified Runtime Bugs, Slim Prompts/Skills & Prune Dead Code

## Why

An independent 4-subagent audit across SpecOvO's runtime, gateway, CardKit views, Git closeout, and 3-namespace prompt/skill system surfaced verified concurrency, isolation, and lifecycle defects — including `Subagent` `send_message` deadlocks, zero-commit `finish` false-positives, `WebAccessExtension` `.env` leakage into `process.env`, unobserved Feishu `WSClient` terminal disconnects, `/tmp` split-brain & unmasked default `~/specovo-repos`, CardKit `<= 30 KB` / image-key crashes, unpersisted `SpecCloudDocsMirror` tokens, Git Graph parallel merge commit attribution hijacking, `coding-harnesses` orphan `workspace create` desync, and ~2,000+ lines of unreachable legacy dead code and repeated prompt text. Resolving these defects and consolidating duplicate infrastructure hardens production reliability while cutting per-turn prompt bloat and maintenance surface.

## Affected Capabilities

- `agents/orchestrator-and-subagents.md` (modified)
- `storage/config-and-state.md` (modified)

## Out of Scope

- Changing user-facing product workflows, RBAC permissions, or `config.jsonc` / `feishu.jsonc` schema contracts.
- Introducing any new third-party runtime or development dependencies.
- Breaking public top-level symbol exports in `src/index.ts` verified by `tests/cli/public-api.test.ts`.

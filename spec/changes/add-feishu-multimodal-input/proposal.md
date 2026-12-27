# Proposal: Feishu Multimodal Attachment & Quote Input with Unified `artifacts/`

## Why

Developers collaborating in bound Feishu project groups frequently send screenshots, uncompressed image files, plain-text/code files, rich-text `post` attachments, and quote-replies (`parent_id`), yet SpecOvO currently parses only plain text, runs `createReadTool()` without an image processor, drops non-text messages during offline startup catch-up, and splits project non-Git storage across two redundant environment variables (`$SPECOVO_PROOF_ARTIFACTS_DIR` and `$SPECOVO_SCRATCH_DIR`) with silent `> 24h` startup auto-pruning on `artifacts/tmp/`. This change enables native multimodal `pi-roam`-style `<attachment>` and `<quote>` user turns (including lossless CardKit 2.0 bot-card quote lookup and multimodal XML offline recovery), wires `createNodePiImages()` across user turns and `createReadTool({ images })`, and unifies `projects/<project>/artifacts/` under a single `$SPECOVO_ARTIFACTS_DIR` with zero background auto-deletion.

## Affected Capabilities

- `storage/config-and-state.md`
- `execution/worktree-and-sandbox.md`
- `agents/orchestrator-and-subagents.md`
- `feishu/bot-and-thread-cards.md`
- `feishu/review-docs-and-approvals.md`

## Out of Scope

- `Global Admin` Bot DM attachment staging or DM `read` tools, audio/video (`audio`) processing, custom PDF/Office parser wrappers or skills, relaxing `pi-web-access` `fetch_content`'s strict `http(s)://`-only local-path block, adding `images` parameters to `subagent_spawn`/`send_message`, adding `parameters.vision` to `config.jsonc`, gateway debounce timers, or a `specovo cache` CLI subsystem.

## Global Updates

- **`spec/OVERVIEW.md` (`## 2. Glossary` & `## 3. Capability Map`)**:
  - Replace split `artifacts/<slug>/` + `artifacts/tmp/` (`$SPECOVO_SCRATCH_DIR` with `> 24h` startup pruning) and `$SPECOVO_PROOF_ARTIFACTS_DIR`/`$SPECOVO_SCRATCH_DIR` references across `Target Repository`, `Orchestrator`, `Subagent`, `Coder & Reviewer Slots`, and `Capability Map` with the single unified non-Git project directory `projects/<project>/artifacts/` (`$SPECOVO_ARTIFACTS_DIR`, shared across `Orchestrator`, `Subagent`, and `Herdr` harnesses with zero startup auto-pruning, hosting `artifacts/<slug>/`, `artifacts/attachments/`, and ordinary `artifacts/tmp/` subdirectories).
  - Note native bound-group multimodal Feishu conversation input (inline fitted images via `createNodePiImages`, raw streamed file attachments under `artifacts/attachments/`, `post.files` extraction, lossless `<quote>` resolution including CardKit 2.0 bot-card summaries, `createReadTool({ images })`, and multimodal XML `<missed_messages>` offline recovery).
- **`spec/CONSTITUTION.md` (`## 1. Tech Stack & Dependency Allowlist`, `## 2. Architectural & Security Boundaries` & `## 3. Conventions & Taste`)**:
  - Zero new third-party npm dependencies (reusing `@earendil-works/pi-durable/images/pi-images/node` and `@earendil-works/pi-durable/images/fit`).
  - Under `## 2. Architectural & Security Boundaries`, remove `> 24h` startup `artifacts/tmp/` pruning and consolidate `SPECOVO_PROOF_ARTIFACTS_DIR` + `SPECOVO_SCRATCH_DIR` into the single `SPECOVO_ARTIFACTS_DIR` (`projects/<project>/artifacts/`, reserving `"tmp"` and `"attachments"` from workflow slugs and storing bound-group Feishu attachments in `projects/<project>/artifacts/attachments/` and local CardKit 2.0 bot-card Markdown summaries under `projects/<project>/state/`).
  - Under `## 3. Conventions & Taste`, replace `SPECOVO_PROOF_ARTIFACTS_DIR` in `skills/development/` description with `$SPECOVO_ARTIFACTS_DIR`.

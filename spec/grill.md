# Grill Checkpoint — Local & Feishu Document Reading (`add-document-reading-support`)

## Seed Intent

Enable SpecOvO's internal `pi-durable` agents (`Orchestrator` and `Subagent`) to read local binary documents (`.pdf`, `.docx`, `.xlsx`, `.pptx`, and OOXML/ZIP structures) with zero external host dependencies via an ordinary self-contained skill bundling Node-runnable JS modules, while closing remaining Feishu Cloud Doc share-card URL extraction and `--as bot` permission guidance gaps.

## Settled Decisions

- **Read-Only Scope Strictly on Internal `pi-durable` Agents (`Orchestrator` & `Subagent`)**: Focus strictly on reading/extracting document content (document authoring/generation is out of scope), and scope the new skill strictly to internal `pi-durable` sessions (`Orchestrator` and `Subagent` via `skills/workflow/local-docs/`; `Herdr` external harnesses and `skills/development/` remain untouched).
- **Ordinary Self-Contained Skill Directory (`SKILL.md` + `lib/` Modules, Zero Skill-Loader or Tool Changes)**: Keep `pi`'s built-in `read` tool, skill discovery/loading logic (`skills-extension.ts`), and `bwrap` environment variables (`no NODE_PATH` injection) completely untouched, and do not introduce any rigid wrapper CLI (`no specovo-doc`) or `@earendil-works/pi-codemode`. Instead, ship an ordinary skill directory (`skills/workflow/local-docs/`) containing `SKILL.md` plus self-contained `lib/` JS modules that `Orchestrator` and `Subagent` import and execute directly with `node` inside `bash` (composing with `$SPECOVO_ARTIFACTS_DIR/tmp/` and native `read` when inspecting rendered PDF page PNGs or extracted embedded images).
- **`[GLOBAL]` Approved Self-Contained Document-Reading JS Libraries & Skill Counts (`16 / 11 / 6`)**: Amend `spec/CONSTITUTION.md` and `spec/OVERVIEW.md` to approve `unpdf` and `@napi-rs/canvas` (PDF metadata, page text extraction, embedded images, and in-process PDF page-to-PNG rendering without host Poppler), `exceljs` (`.xlsx` / `.csv` sheets, merged cells, values, and formulas), `mammoth` (`.docx` text/HTML and embedded image extraction), and `jszip` + `fast-xml-parser` (`.pptx` slides/speaker notes and general OOXML inspection), and update staged skill counts to `16` for `Orchestrator` (`skills/workflow/`) and `11` for `Subagent` (leaving `skills/development/` at `6`).
- **Feishu Share-Card URL Extraction & `--as bot` Cloud Doc Visibility Guidance**: Extend Feishu incoming message and `<quote>` parsing for `interactive` cards (such as Feishu "Share to Chat" Cloud Doc cards) to preserve card titles, readable text, and target link URLs (`href` / `url` / `open_url` / `multi_url`) alongside existing `state/bot-cards.json` lookup and fallback placeholder filtering, and add concise `Orchestrator` / `Subagent` prompt guidance instructing agents to explain Feishu tenant link-sharing or group/bot collaborator access whenever `lark-cli --as bot` receives a permission-denied error on a private user document.

## Open Frontier

(None — all product and technical decisions converged.)

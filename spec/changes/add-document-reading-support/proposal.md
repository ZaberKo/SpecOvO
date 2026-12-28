# Proposal — Local & Feishu Document Reading Support (`add-document-reading-support`)

## Why

Bound-group Feishu conversations already stage uploaded files under `projects/<project>/artifacts/attachments/` and expose `lark-cli --as bot` skills for Feishu Cloud Docs, but internal `pi-durable` agents (`Orchestrator` and `Subagent`) lack a zero-host-dependency way to read local `.pdf`, `.docx`, `.xlsx`, and `.pptx` files inside `bwrap` without relying on inconsistent external Python/LibreOffice/Poppler installations, Feishu `interactive` share cards drop shared document URLs, and Feishu Desktop forces every non-image file upload to be sent as a standalone `message_type: "file"` message separate from the user's text. Shipping an ordinary self-contained `doc-reader` skill (`SKILL.md` + pre-bundled Node-runnable `lib/` modules), lossless `interactive` card URL extraction, and active-thread standalone `file` queueing (`originalName + SHA-256` deduplication with an in-place headerless CardKit 2.0 list receipt showing zero `(Edited)` suffix until the user's follow-up message arrives) lets teammates seamlessly upload and inspect local documents or shared Feishu Cloud Docs without premature LLM turns or external host dependencies.

## Affected Capabilities

- `storage/config-and-state.md` (modified)
- `agents/orchestrator-and-subagents.md` (modified)
- `feishu/bot-and-thread-cards.md` (modified)

## Out of Scope

- Authoring, editing, or generating `.pdf`, `.docx`, `.xlsx`, or `.pptx` deliverable files.
- Modifying `pi`'s built-in `read` tool schema, `skills-extension.ts` skill-loading logic, `bwrap` `NODE_PATH` / environment variables, or `Herdr` external harness skills (`skills/development/`).
- Introducing a rigid document-wrapper CLI (`specovo-doc`), MCP servers, `@earendil-works/pi-codemode`, or host Python/LibreOffice/Poppler dependencies.
- Parsing legacy pre-2007 OLE2 binary formats (`.doc`, `.xls`, `.ppt`) natively.

## Global Updates

### `spec/CONSTITUTION.md`

- **`## 1. Tech Stack & Dependency Allowlist` -> `Approved Production Dependencies`**:
  - Add self-contained read-only document-parsing primitives powered by the bundled `skills/workflow/doc-reader/` skill for internal `pi-durable` agents (`Orchestrator` and `Subagent`):
    - `unpdf` and `@napi-rs/canvas` (PDF metadata/bookmarks, paged text extraction, embedded image extraction, and in-process Skia PDF page-to-PNG rasterization with system-font CJK support and zero host Poppler or network dependency).
    - `exceljs` (`.xlsx` / `.csv` worksheet structure, merged-cell resolution, cell values, and formulas).
    - `mammoth` (`.docx` clean text/HTML extraction and embedded image extraction).
    - `jszip` and `fast-xml-parser` (`.pptx` slide/speaker-note extraction and general OOXML `.docx`/`.xlsx`/`.pptx` archive XML inspection).
- **`## 2. Architectural & Security Boundaries` & `## 3. Conventions & Taste` -> `3-Namespace Actor-Scoped Skills`**:
  - Update actor-scoped `<available_skills>` counts from `15 / 10 / 6` to **`16 / 11 / 6`**:
    1. `skills/workflow/` (`16` visible to `Orchestrator`): `8` packaged workflow skills (`spec-bootstrap`, `spec-grill`, `spec-plan`, `spec-apply`, `spec-verify`, `spec-sync`, `feishu-control`, and self-contained `doc-reader` bundling `SKILL.md` + `lib/` Node ESM modules) + `8` unmodified official `lark-*` skills.
    2. `skills/subagent/` (`11` visible to `Subagent`): unmodified official `herdr` + single-file `coding-harnesses/SKILL.md` + shared `doc-reader` + `8` unmodified `lark-*` skills.
    3. `skills/development/` (`6` visible to external `Coder` and `Reviewer` harnesses, unchanged).

### `spec/OVERVIEW.md`

- **`## 2. Glossary` (`Orchestrator`, `Subagent`) & `## 3. Capability Map`**:
  - Update `<available_skills>` counts from `15 / 10 / 6` (`15` `Orchestrator`, `10` `Subagent`, `6` `development`) to **`16 / 11 / 6`** (`16` `Orchestrator`, `11` `Subagent`, `6` `development`), noting the ordinary self-contained `doc-reader` skill (`SKILL.md` + `lib/` Node ESM modules for `.pdf`, `.docx`, `.xlsx`, `.pptx`) on `Orchestrator` and `Subagent` and Feishu `interactive` share-card URL extraction.

# Grill: Feishu Conversation Image and Document Input Support

## Seed Intent

Enable users in Feishu conversations to send (and quote-reply to) text, images, and documents/files directly to SpecOvO so `Orchestrator`, persistent `Subagent`s, and external `Herdr` `Coder`/`Reviewer` harnesses (`claude`, `codex`, `agy`, `pi`) can view screenshots, read uploaded files, and consume quoted/document context seamlessly without bloating context windows or altering subagent tool schemas.

## Settled Decisions

- **Supported Modalities & Surfaces**: `[GLOBAL]` Support **text, images, and documents/files** across bound project groups (main-group `@Bot` turns, quote-replies, and active threads) and `Global Admin` Bot DM — covering raster images (PNG, JPEG, WebP, GIF, BMP) and file attachments (`<= 25 MB` streamed raw to disk without host-daemon parsing), while excluding audio and video streaming media.
- **Scratch Staging & Native `pi-durable` Image Fitting (`createNodePiImages`)**:
  - Stream incoming Feishu resources (`im.v1.messageResource`) into `$SPECOVO_SCRATCH_DIR` (`projects/<project>/artifacts/tmp/feishu-attachments/` for bound projects, or isolated `0700` `SPECOVO_HOME/run/dm-attachments/` for `Global Admin` DM, pruned after `24h` on startup).
  - Use `@earendil-works/pi-durable/images/pi-images/node` (`createNodePiImages` + `fitImages`) for user-message image fitting (relying on `pi-ai`'s native `model.input.includes("image")` detection and per-request non-vision placeholder downgrade, plus an optional `config.jsonc` `parameters.vision?: boolean` override for custom `baseUrl` models) and pass `{ images }` directly into native `createReadTool({ images })` on both `Orchestrator` and `Subagent`.
  - Keep `subagent_spawn` and `send_message` schemas unchanged (zero extra `images` parameter); downstream `Subagent`s and `Herdr` harnesses consume staged scratch `path`s on demand.
- **`pi-roam`-Style `<attachment>` XML Multimodal `UserMessage` Layout**:
  - Package same-turn text, quotes, and attachments into a **single** `role: "user"` message `content` block array (invisible in Feishu UI), resetting `n="1..k"` per user turn.
  - Normalize `kind` by file-header magic bytes rather than Feishu outer `message_type`: any supported raster image (including uncompressed original images uploaded as `"file"`) becomes `kind="image"` wrapped in `<attachment ...>` + `{ type: "image" }` + `</attachment>`, while non-raster files (including `.svg` XML text, code, PDFs, Office docs) become self-closing `<attachment .../>` (`kind="file"`).
  - Always write clean deterministic ASCII scratch filenames on disk (`.../img-<8-hex>.<ext>` and `.../file-<8-hex>.<ext>`, hashed from `message_id + resource_key` for replay idempotency), decoupled from user filenames.
  - Include `original_name="..."` **only** when the attachment carries a real original filename (omitted for pasted chat screenshots), with strict XML attribute escaping (`&`, `"`, `<`, `>`, and control/newline characters) on all attribute values.
- **Feishu `post.files`, Quote-Reply (`parent_id`) & `~2s` Micro-Coalescing**:
  - Extract top-level `files: [{ file_key, file_name, is_folder }]` and inline `{ tag: "img" }` inside `message_type: "post"` payloads alongside standalone `image` and `file` messages.
  - Resolve explicit Feishu quote-replies (`parent_id` via `im.v1.message.get`) across main-group `@Bot` thread creation, `p2p` DM quotes, and in-thread sub-message quotes (`parent_id !== root_id`), packaging quoted text (`<quote>...</quote>`) and quoted attachments into the turn.
  - Dispatch immediately (`0ms`) whenever text is present; apply a **`~2s` micro-debounce window** only to bare no-text `image`/`file` messages in active threads/DM (flushing immediately if text arrives or auto-dispatching after `~2s`); ignore unmentioned bare attachments in main group chats.
- **Native `read` + Scoped `pi-web-access` Local PDF Extraction (Zero Custom `read` Document Wrapper)**: `[GLOBAL]` Do **not** wrap `read` with custom PDF/Office parsers — keep `pi-durable`'s native `createReadTool({ images })` untouched, let agents handle arbitrary file formats via their existing sandbox tools / coding harnesses, and narrowly allow `pi-web-access` `fetch_content`'s built-in local `.pdf` extractor (`extractLocalPDF` / `unpdf`) strictly for `realpath`-verified `.pdf` files inside the active session's allowed project roots (`$SPECOVO_SCRATCH_DIR` and `<worktree>` / `<repoPath>`), keeping all other host filesystem paths and `SPECOVO_HOME` secrets blocked.

## Open Frontier

(None — converged and awaiting user confirmation to generate the change plan.)

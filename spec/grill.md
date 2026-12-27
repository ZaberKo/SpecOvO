# Grill: Feishu Conversation Image and File Input Support & Unified `artifacts/` Cleanup

## Seed Intent

Enable users in bound Feishu project groups to send (and quote-reply to) text, images, and files natively in SpecOvO while simplifying `projects/<project>/artifacts/` into a single unified non-Git project directory (removing startup `artifacts/tmp/` auto-pruning and retiring the split `SPECOVO_PROOF_ARTIFACTS_DIR` / `SPECOVO_SCRATCH_DIR` environment variables) and cleaning up system/recovery prompt envelopes.

## Settled Decisions

- **Focused Bound-Project Scope (Native Text, Images & Raw Staged Files — Zero Extra Bloat)**: `[GLOBAL]`
  - Scope strictly to **bound Feishu project groups** (main-group `@Bot` turns, quote-replies, active threads, and offline thread catch-up) — **cut** DM attachment staging, custom PDF/Office parser wrappers or skills, `config.jsonc` `parameters.vision` schema additions, and gateway debounce timers (relying on immediate dispatch + existing `steer`), keeping `pi-web-access` `fetch_content` 100% HTTP(S)-only untouched.
  - Stream Feishu `im.v1.messageResource` responses directly to disk with **no artificial size cap** on SpecOvO's side (`pi-durable` `read` enforces its built-in `2,000 lines` / `50 KB` cap, and agents pick appropriate tools by file extension; surface download errors cleanly only if Feishu's own API fails).
- **Unified `projects/<project>/artifacts/` Directory (Zero Auto-Pruning, Zero `specovo cache` CLI, Single `$SPECOVO_ARTIFACTS_DIR`)**: `[GLOBAL]`
  - Remove automatic `> 24h` `pruneProjectScratchDirectories()` startup deletion; treat `artifacts/tmp/` as an ordinary subdirectory with zero special lifecycle magic, and do **not** add a `specovo cache` CLI subsystem.
  - Expose the entire `projects/<project>/artifacts/` directory uniformly across `Orchestrator`, `Subagent`, and `Herdr` `Coder`/`Reviewer` harnesses (`--add-dir "$SPECOVO_ARTIFACTS_DIR"`), storing Feishu conversation attachments under `projects/<project>/artifacts/attachments/`.
  - Retire both `$SPECOVO_PROOF_ARTIFACTS_DIR` and `$SPECOVO_SCRATCH_DIR` across runtime and skills, replacing them with the single `$SPECOVO_ARTIFACTS_DIR` (`projects/<project>/artifacts/`).
- **Native `pi-durable` Image Fitting, `createReadTool({ images })` & `pi-durable`-Backed Idempotency**:
  - Wire `@earendil-works/pi-durable/images/pi-images/node` (`createNodePiImages` + `fitImages`) for user-message image fitting and into native `createReadTool({ images })` on `Orchestrator` and `Subagent` (relying on `pi-ai` native `model.input.includes("image")` detection + placeholder downgrade); keep `subagent_spawn` and `send_message` schemas unchanged.
  - Combine `pi-durable`'s native `requestId` (`session.submissionByRequest(conversationId, messageId)`) short-circuit before attachment download with atomic `.tmp -> rename` staging keyed by `(sourceMessageId, resourceKey)` (`sha256` 8-hex prefix) so replayed events, offline catch-up, and repeated quotes across threads never re-download or expose half-written files.
- **`pi-roam`-Style `<attachment>`, `<quote>`, Concise XML `[System Recovery Notice]` & Prompt ID Scrubbing**:
  - Combine same-turn content into a **single** `role: "user"` message `content` block array, resetting `n="1..k"` per user turn.
  - Normalize `kind` by file-header magic bytes: raster images (PNG, JPEG, WebP, GIF, BMP — including original uncompressed images uploaded as `"file"`) become `kind="image"` wrapped in `<attachment ...>` + `{ type: "image" }` + `</attachment>`, while non-raster files become self-closing `<attachment .../>` (`kind="file"`).
  - Use **absolute paths** in `path="..."` (`.../artifacts/attachments/img-<8-hex>.<ext>` and `.../artifacts/attachments/file-<8-hex>.<ext>`), and include XML-attribute-escaped `original_name="..."` **only** when a real original filename exists.
  - Parse top-level `files: [{ file_key, file_name, is_folder }]` and inline `{ tag: "img" }` inside `message_type: "post"` payloads alongside standalone `image` and `file` messages.
  - Scrub raw Feishu `open_id` / `message_id` hashes across LLM prompt envelopes (`<quote sender="...">`, `<message sender="...">`, and `[System Approval Verified]` `approvedBy: <name>` without `(${approvedById})`).
  - Resolve explicit Feishu quote-replies (`parent_id`) into `<quote sender="...">...</quote>` ahead of the user's message without escaping quoted body text, using a persisted local `messageId -> clean Markdown` index for SpecOvO's own CardKit 2.0 `card_id` cards and JSON AST traversal for non-CardKit third-party inline cards.
  - Keep `[System Recovery Notice]` (Variant A & Variant B) concise and natural as multimodal `UserInput` blocks using `<interrupted_state ...>` (`<subagent id="..." description="..." .../>`) and `<missed_messages><message sender="...">...</message></missed_messages>`, retaining essential conditional `Subagent` inspection + in-place `send_message({ id, message })` recovery guidance without verbose boilerplate.

## Open Frontier

(None — converged.)

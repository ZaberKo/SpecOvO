import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { afterEach, describe, expect, it } from "vitest";
import {
  assembleBoundGroupMultimodalInput,
  assembleSingleFeishuMessageBlocks,
  computeAttachmentHash8,
  detectRasterImageMagic,
  escapeXmlAttribute,
  extractInteractiveCardText,
  FEISHU_CARD_UPGRADE_PLACEHOLDER,
  FeishuThreadRouter,
  GroupRoleSynchronizer,
  isValidFeishuResourceKey,
  parseFeishuMessageContent,
} from "../../src/feishu/gateway/index.js";
import type {
  FeishuBotConfig,
  FeishuIncomingMessageEvent,
  FeishuProjectBinding,
  FeishuProjectStoreAdapter,
  FeishuSdkClient,
  RoutedOrchestratorTurn,
} from "../../src/feishu/types.js";

// ============================================================================
// Pure-Node PNG Generator (Zero External Dependencies)
// ============================================================================

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createSolidPng(width: number, height: number, rgb: [number, number, number] = [40, 120, 220]): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // Build one scanline and repeat it so even 2400x2200 PNGs generate in a few milliseconds.
  const rowBytes = 1 + width * 3;
  const singleRow = Buffer.alloc(rowBytes);
  singleRow[0] = 0; // filter type None
  for (let x = 0; x < width; x += 1) {
    const offset = 1 + x * 3;
    singleRow[offset] = rgb[0];
    singleRow[offset + 1] = rgb[1];
    singleRow[offset + 2] = rgb[2];
  }
  const rawImage = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    singleRow.copy(rawImage, y * rowBytes);
  }
  const compressed = zlib.deflateSync(rawImage, { level: 1 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function readPngDimensions(bytes: Buffer): { width: number; height: number } {
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
}

function createValidBmp(width = 2, height = 2): Buffer {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const fileSize = 54 + pixelBytes;
  const buf = Buffer.alloc(fileSize);
  buf.write("BM", 0, "ascii");
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt16LE(0, 6);
  buf.writeUInt16LE(0, 8);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  return buf;
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "specovo-multimodal-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

// ============================================================================
// 1. Rich Feishu Message & `post.files` Parser Tests
// ============================================================================

describe("Feishu multimodal message parser", () => {
  it("extracts interleaved post text, inline nodes, bot mentions, inline img/media, and deduplicated post.files", () => {
    const payload = {
      post: {
        zh_cn: {
          title: "UI Review",
          content: [
            [
              { tag: "at", user_id: "ou_bot_1", user_name: "SpecOvO" },
              { tag: "text", text: " Compare screenshot with " },
              { tag: "a", text: "Figma spec", href: "https://figma.example.com/1" },
              { tag: "text", text: " cc " },
              { tag: "at", user_id: "ou_alice", user_name: "Alice" },
            ],
            [
              { tag: "img", image_key: "img_v3_inline_1" },
            ],
            [
              { tag: "text", text: "Check " },
              { tag: "code", text: "header.tsx" },
              { tag: "br" },
              { tag: "code_block", language: "ts", text: "function header() {\n  return true;\n}" },
              { tag: "hr" },
              { tag: "md", text: "**Spacing** must be `16px`" },
            ],
            [
              { tag: "media", file_key: "file_v3_media_1", file_name: "clip.mp4" },
            ],
          ],
          files: [
            { file_key: "file_v3_media_1", file_name: "clip.mp4", is_folder: false },
            { file_key: "file_v3_folder_skip", file_name: "docs", is_folder: true },
            { file_key: "file_v3_mockup_2", file_name: 'mockup "v2".png', is_folder: false },
            { file_key: "file_v3_sql_3", file_name: "schema.sql" },
            { file_key: "../bad/key", file_name: "evil.txt" },
          ],
        },
      },
    };

    const parsed = parseFeishuMessageContent(
      {
        messageType: "post",
        content: JSON.stringify(payload),
      },
      "ou_bot_1",
    );

    expect(parsed.isBotMention).toBe(true);
    expect(parsed.cleanText).toContain("UI Review");
    expect(parsed.cleanText).toContain("Compare screenshot with [Figma spec](https://figma.example.com/1) cc @Alice");
    expect(parsed.cleanText).not.toContain("@SpecOvO");
    expect(parsed.cleanText).toContain("`header.tsx`");
    expect(parsed.cleanText).toContain("```ts\nfunction header() {\n  return true;\n}\n```");
    expect(parsed.cleanText).toContain("**Spacing** must be `16px`");

    // Verify exact interleaved order: text -> img -> text -> media -> post.files (deduped & folder-skipped)
    expect(parsed.segments).toEqual([
      {
        kind: "text",
        text: "UI Review\nCompare screenshot with [Figma spec](https://figma.example.com/1) cc @Alice",
      },
      {
        kind: "attachment",
        sourceType: "image",
        resourceKey: "img_v3_inline_1",
      },
      {
        kind: "text",
        text: "Check `header.tsx`\n```ts\nfunction header() {\n  return true;\n}\n```\n---\n**Spacing** must be `16px`",
      },
      {
        kind: "attachment",
        sourceType: "file",
        resourceKey: "file_v3_media_1",
        originalName: "clip.mp4",
      },
      {
        kind: "attachment",
        sourceType: "file",
        resourceKey: "file_v3_mockup_2",
        originalName: 'mockup "v2".png',
      },
      {
        kind: "attachment",
        sourceType: "file",
        resourceKey: "file_v3_sql_3",
        originalName: "schema.sql",
      },
    ]);

    expect(parsed.attachments).toEqual([
      { sourceType: "image", resourceKey: "img_v3_inline_1" },
      { sourceType: "file", resourceKey: "file_v3_media_1", originalName: "clip.mp4" },
      { sourceType: "file", resourceKey: "file_v3_mockup_2", originalName: 'mockup "v2".png' },
      { sourceType: "file", resourceKey: "file_v3_sql_3", originalName: "schema.sql" },
    ]);
  });

  it("handles standalone image, file, audio voice bubbles, and rejects unsafe resource keys", () => {
    const imgParsed = parseFeishuMessageContent({
      messageType: "image",
      content: JSON.stringify({ image_key: "img_v3_standalone_1" }),
    });
    expect(imgParsed.cleanText).toBe("");
    expect(imgParsed.attachments).toEqual([
      { sourceType: "image", resourceKey: "img_v3_standalone_1" },
    ]);
    expect(imgParsed.attachments[0]?.originalName).toBeUndefined();

    const fileParsed = parseFeishuMessageContent({
      messageType: "file",
      content: JSON.stringify({ file_key: "file_v3_standalone_2", file_name: "report.pdf" }),
    });
    expect(fileParsed.attachments).toEqual([
      { sourceType: "file", resourceKey: "file_v3_standalone_2", originalName: "report.pdf" },
    ]);

    const folderFileParsed = parseFeishuMessageContent({
      messageType: "file",
      content: JSON.stringify({ file_key: "file_v3_folder", file_name: "folder", is_folder: true }),
    });
    expect(folderFileParsed.attachments).toEqual([]);

    const audioParsed = parseFeishuMessageContent({
      messageType: "audio",
      content: JSON.stringify({ file_key: "file_v3_audio_1", duration: 4200 }),
    });
    expect(audioParsed.rawText).toBe("");
    expect(audioParsed.cleanText).toBe("");
    expect(audioParsed.segments).toEqual([]);
    expect(audioParsed.attachments).toEqual([]);

    expect(isValidFeishuResourceKey("img_v3_abc-123.0")).toBe(true);
    expect(isValidFeishuResourceKey("")).toBe(false);
    expect(isValidFeishuResourceKey("../escape")).toBe(false);
    expect(isValidFeishuResourceKey("a/b")).toBe(false);
    expect(isValidFeishuResourceKey("a\\b")).toBe(false);
    expect(isValidFeishuResourceKey("key with space")).toBe(false);
    expect(isValidFeishuResourceKey("key\nnewline")).toBe(false);
    expect(isValidFeishuResourceKey("key\0nul")).toBe(false);
  });
});

// ============================================================================
// 2. Bound-Group Routing Tests (Attachments & Quotes)
// ============================================================================

describe("FeishuThreadRouter multimodal bound-group routing", () => {
  function createRouterHarness() {
    const project: FeishuProjectBinding = {
      name: "alpha",
      repoPath: "/tmp/repo-alpha",
      chatId: "oc_alpha",
      maintainers: ["ou_maint"],
      members: ["ou_member"],
      initialized: true,
    };
    const feishuConfig: FeishuBotConfig = {
      appId: "cli_test",
      botOpenId: "ou_bot",
      globalAdmins: ["ou_maint"],
    };
    const store: FeishuProjectStoreAdapter = {
      readFeishuConfig: () => feishuConfig,
      getProject: (id) => (id === "alpha" ? project : undefined),
      findProjectByChatId: (chatId) => (chatId === "oc_alpha" ? project : undefined),
      listProjects: () => [project],
      updateProjectRoles: () => {},
    };
    const roleSync = new GroupRoleSynchronizer({
      store,
      getClient: () => undefined,
    });
    const turns: RoutedOrchestratorTurn[] = [];
    const dmEvents: Array<{ messageId: string; text: string }> = [];
    const router = new FeishuThreadRouter({
      store,
      roleSync,
      getClient: () => undefined,
      getBotOpenId: () => "ou_bot",
      onOrchestratorTurn: (turn) => {
        turns.push(turn);
      },
      onDirectMessage: (dm) => {
        dmEvents.push({ messageId: dm.messageId, text: dm.text });
      },
    });
    return { router, turns, dmEvents };
  }

  it("routes main-chat @Bot attachment/quote turns with empty cleanText and active-thread standalone images immediately, while logging unmentioned main-chat images as chatter", async () => {
    const { router, turns, dmEvents } = createRouterHarness();

    // 1. Unmentioned standalone image in main group -> logged_main_group_chatter
    const unmentionedImg: FeishuIncomingMessageEvent = {
      event_id: "evt_unmentioned_img",
      sender: { sender_type: "user", sender_id: { open_id: "ou_member" } },
      message: {
        message_id: "om_main_img_1",
        chat_id: "oc_alpha",
        chat_type: "group",
        message_type: "image",
        content: JSON.stringify({ image_key: "img_v3_main_1" }),
      },
    };
    expect((await router.handleIncomingEvent(unmentionedImg)).kind).toBe("logged_main_group_chatter");
    expect(turns).toHaveLength(0);

    // 2. Main-chat quote of that image with only `@Bot` (empty cleanText!) -> routes immediately!
    const quoteMentionOnly: FeishuIncomingMessageEvent = {
      event_id: "evt_quote_mention_only",
      sender: { sender_type: "user", sender_id: { open_id: "ou_member" } },
      message: {
        message_id: "om_quote_root_1",
        parent_id: "om_main_img_1",
        chat_id: "oc_alpha",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "SpecOvO" }],
      },
    };
    const quoteOutcome = await router.handleIncomingEvent(quoteMentionOnly);
    expect(quoteOutcome.kind).toBe("routed_to_orchestrator");
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      messageId: "om_quote_root_1",
      parentMessageId: "om_main_img_1",
      messageType: "text",
      isBotMention: true,
      isNewThread: true,
      text: "",
      hasAttachments: false,
    });

    // 3. Standalone image inside the active thread (empty cleanText, no @Bot) -> routes immediately!
    const inThreadImage: FeishuIncomingMessageEvent = {
      event_id: "evt_thread_img",
      sender: { sender_type: "user", sender_id: { open_id: "ou_maint" } },
      message: {
        message_id: "om_thread_img_2",
        root_id: "om_quote_root_1",
        parent_id: "om_quote_root_1",
        chat_id: "oc_alpha",
        chat_type: "group",
        message_type: "image",
        content: JSON.stringify({ image_key: "img_v3_thread_2" }),
      },
    };
    const threadImgOutcome = await router.handleIncomingEvent(inThreadImage);
    expect(threadImgOutcome.kind).toBe("routed_to_orchestrator");
    expect(turns).toHaveLength(2);
    expect(turns[1]).toMatchObject({
      threadId: turns[0]!.threadId,
      rootMessageId: "om_quote_root_1",
      parentMessageId: "om_quote_root_1",
      messageId: "om_thread_img_2",
      messageType: "image",
      isNewThread: false,
      text: "",
      hasAttachments: true,
      segments: [{ kind: "attachment", sourceType: "image", resourceKey: "img_v3_thread_2" }],
    });

    // 4. Active-thread audio voice bubble, is_folder: true file, and empty text are ignored cleanly
    const inThreadAudio: FeishuIncomingMessageEvent = {
      event_id: "evt_thread_audio",
      sender: { sender_type: "user", sender_id: { open_id: "ou_maint" } },
      message: {
        message_id: "om_thread_audio_3",
        root_id: "om_quote_root_1",
        parent_id: "om_quote_root_1",
        chat_id: "oc_alpha",
        chat_type: "group",
        message_type: "audio",
        content: JSON.stringify({ file_key: "file_v3_audio_ignored", duration: 4000 }),
      },
    };
    expect((await router.handleIncomingEvent(inThreadAudio)).kind).toBe(
      "ignored_unsupported_or_empty",
    );

    const inThreadFolderFile: FeishuIncomingMessageEvent = {
      event_id: "evt_thread_folder",
      sender: { sender_type: "user", sender_id: { open_id: "ou_maint" } },
      message: {
        message_id: "om_thread_folder_4",
        root_id: "om_quote_root_1",
        parent_id: "om_quote_root_1",
        chat_id: "oc_alpha",
        chat_type: "group",
        message_type: "file",
        content: JSON.stringify({
          file_key: "file_v3_folder_ignored",
          file_name: "design-assets",
          is_folder: true,
        }),
      },
    };
    expect((await router.handleIncomingEvent(inThreadFolderFile)).kind).toBe(
      "ignored_unsupported_or_empty",
    );

    const inThreadEmptyText: FeishuIncomingMessageEvent = {
      event_id: "evt_thread_empty",
      sender: { sender_type: "user", sender_id: { open_id: "ou_member" } },
      message: {
        message_id: "om_thread_empty_5",
        root_id: "om_quote_root_1",
        parent_id: "om_quote_root_1",
        chat_id: "oc_alpha",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "   " }),
      },
    };
    expect((await router.handleIncomingEvent(inThreadEmptyText)).kind).toBe(
      "ignored_unsupported_or_empty",
    );
    expect(turns).toHaveLength(2);

    // 5. Bot DM remains text-only untouched
    const dmEvent: FeishuIncomingMessageEvent = {
      event_id: "evt_dm_1",
      sender: { sender_type: "user", sender_id: { open_id: "ou_maint" } },
      message: {
        message_id: "om_dm_1",
        chat_id: "oc_dm_admin",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "status" }),
      },
    };
    expect((await router.handleIncomingEvent(dmEvent)).kind).toBe("routed_dm");
    expect(dmEvents).toEqual([{ messageId: "om_dm_1", text: "status" }]);
  });
});

// ============================================================================
// 3. Multimodal Attachment Staging, Magic-Byte Fitter & Quote Assembler Tests
// ============================================================================

describe("assembleBoundGroupMultimodalInput & assembleSingleFeishuMessageBlocks", () => {
  it("returns plain string content when a turn has only text (zero quotes and zero attachments)", async () => {
    const attachmentsDir = path.join(await makeTempDir(), "attachments");
    const parsed = parseFeishuMessageContent({
      messageType: "text",
      content: JSON.stringify({ text: "Implement dark mode toggle" }),
    });

    const result = await assembleBoundGroupMultimodalInput({
      attachmentsDir,
      messageId: "om_text_only",
      parsed,
    });

    expect(result.hasMultimodalBlocks).toBe(false);
    expect(result.content).toBe("Implement dark mode toggle");
    expect(result.plainTextSummary).toBe("Implement dark mode toggle");
    expect(result.nextCounter).toBe(1);
  });

  it("stages interleaved post + post.files, promotes PNG-sent-as-file to kind=image with XML-escaped original_name, keeps SVG/SQL as kind=file, and reuses disk files without re-downloading", async () => {
    const attachmentsDir = path.join(await makeTempDir(), "attachments");
    const smallPng1 = createSolidPng(32, 24, [10, 20, 30]);
    const smallPng2 = createSolidPng(40, 30, [200, 100, 50]);
    const sqlBytes = Buffer.from("CREATE TABLE users (id INT PRIMARY KEY);\n", "utf8");
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>', "utf8");

    const resourcePayloads = new Map<string, { type: string; bytes: Buffer; contentType?: string }>([
      ["img_v3_1", { type: "image", bytes: smallPng1 }],
      ["file_v3_2", { type: "file", bytes: smallPng2, contentType: "application/octet-stream" }],
      ["file_v3_3", { type: "file", bytes: sqlBytes, contentType: "application/octet-stream" }],
      ["file_v3_4", { type: "file", bytes: svgBytes, contentType: "image/svg+xml" }],
    ]);

    const resourceCalls: Array<{ messageId: string; fileKey: string; type: string }> = [];
    const mockClient = {
      im: {
        v1: {
          messageResource: {
            get: async (req: { path: { message_id: string; file_key: string }; params: { type: string } }) => {
              resourceCalls.push({
                messageId: req.path.message_id,
                fileKey: req.path.file_key,
                type: req.params.type,
              });
              const entry = resourcePayloads.get(req.path.file_key);
              if (!entry) {
                throw new Error(`Missing fixture ${req.path.file_key}`);
              }
              expect(req.params.type).toBe(entry.type);
              // Exercise multiple response shapes: Node Readable, writeFile, Web ReadableStream, Buffer
              if (req.path.file_key === "img_v3_1") {
                return {
                  headers: { "content-type": "image/png" },
                  getReadableStream: () => Readable.from([entry.bytes]),
                };
              }
              if (req.path.file_key === "file_v3_2") {
                return {
                  headers: { "content-type": entry.contentType },
                  writeFile: async (targetPath: string) => {
                    await fs.writeFile(targetPath, entry.bytes);
                  },
                };
              }
              if (req.path.file_key === "file_v3_3") {
                return new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(entry.bytes);
                    controller.close();
                  },
                });
              }
              return entry.bytes;
            },
          },
        },
      },
    } as unknown as FeishuSdkClient;

    const postContent = {
      zh_cn: {
        content: [
          [{ tag: "text", text: "Compare screenshot with UI mockup" }],
          [{ tag: "img", image_key: "img_v3_1" }],
          [{ tag: "text", text: "Also inspect schema and icon" }],
        ],
        files: [
          { file_key: "file_v3_2", file_name: 'mockup "v2" <final>&1.png' },
          { file_key: "file_v3_3", file_name: "schema.sql" },
          { file_key: "file_v3_4", file_name: "logo.svg" },
        ],
      },
    };

    const parsed = parseFeishuMessageContent({
      messageType: "post",
      content: JSON.stringify(postContent),
    });

    const imageProcessor = await createNodePiImages({ worker: false });
    const assembled = await assembleBoundGroupMultimodalInput({
      client: mockClient,
      attachmentsDir,
      messageId: "om_post_1",
      parsed,
      imageProcessor,
    });

    expect(assembled.hasMultimodalBlocks).toBe(true);
    expect(assembled.nextCounter).toBe(5);
    expect(Array.isArray(assembled.content)).toBe(true);

    const blocks = assembled.content as Array<TextContent | ImageContent>;
    const textJoined = blocks
      .filter((b): b is TextContent => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    const imageBlocks = blocks.filter((b): b is ImageContent => b.type === "image");

    expect(imageBlocks).toHaveLength(2);
    expect(imageBlocks[0]?.mimeType).toBe("image/png");
    expect(imageBlocks[1]?.mimeType).toBe("image/png");

    // n=1: pasted inline image has NO original_name
    const hash1 = computeAttachmentHash8("om_post_1", "img_v3_1");
    expect(textJoined).toContain(
      `<attachment n="1" kind="image" mime="image/png" bytes="${smallPng1.length}" path="${path.join(attachmentsDir, `img-${hash1}.png`)}">`,
    );
    expect(textJoined).not.toMatch(/<attachment n="1"[^>]*original_name=/);

    // n=2: uncompressed PNG sent as "file" promoted to kind="image" with escaped original_name
    const hash2 = computeAttachmentHash8("om_post_1", "file_v3_2");
    expect(textJoined).toContain(
      `<attachment n="2" kind="image" original_name="mockup &quot;v2&quot; &lt;final&gt;&amp;1.png" mime="image/png" bytes="${smallPng2.length}" path="${path.join(attachmentsDir, `img-${hash2}.png`)}">`,
    );

    // n=3: schema.sql stays self-closing kind="file"
    const hash3 = computeAttachmentHash8("om_post_1", "file_v3_3");
    expect(textJoined).toContain(
      `<attachment n="3" kind="file" original_name="schema.sql" mime="application/sql" bytes="${sqlBytes.length}" path="${path.join(attachmentsDir, `file-${hash3}.sql`)}"/>`,
    );

    // n=4: logo.svg stays self-closing kind="file" (NOT raster!)
    const hash4 = computeAttachmentHash8("om_post_1", "file_v3_4");
    expect(textJoined).toContain(
      `<attachment n="4" kind="file" original_name="logo.svg" mime="image/svg+xml" bytes="${svgBytes.length}" path="${path.join(attachmentsDir, `file-${hash4}.svg`)}"/>`,
    );

    // Verify interleaved ordering: text1 -> n=1 -> text2 -> n=2 -> n=3 -> n=4
    const posText1 = textJoined.indexOf("Compare screenshot with UI mockup");
    const posN1 = textJoined.indexOf('<attachment n="1"');
    const posText2 = textJoined.indexOf("Also inspect schema and icon");
    const posN2 = textJoined.indexOf('<attachment n="2"');
    const posN3 = textJoined.indexOf('<attachment n="3"');
    const posN4 = textJoined.indexOf('<attachment n="4"');
    expect(posText1).toBeGreaterThanOrEqual(0);
    expect(posText1).toBeLessThan(posN1);
    expect(posN1).toBeLessThan(posText2);
    expect(posText2).toBeLessThan(posN2);
    expect(posN2).toBeLessThan(posN3);
    expect(posN3).toBeLessThan(posN4);

    // Zero leftover `.part-*` files
    const stagedFiles = await fs.readdir(attachmentsDir);
    expect(stagedFiles.some((f) => f.startsWith(".part-"))).toBe(false);
    expect(resourceCalls).toHaveLength(4);

    // Re-running on the same (messageId, resourceKey) reuses finalized files without a second API call!
    const secondRun = await assembleBoundGroupMultimodalInput({
      client: mockClient,
      attachmentsDir,
      messageId: "om_post_1",
      parsed,
      imageProcessor,
    });
    expect(secondRun.hasMultimodalBlocks).toBe(true);
    expect(resourceCalls).toHaveLength(4);
  });

  it("resizes > 2000x2000 images via real createNodePiImages() and omits corrupt image bytes gracefully without crashing", async () => {
    const attachmentsDir = path.join(await makeTempDir(), "attachments");
    const hugePng = createSolidPng(2400, 2200, [80, 140, 200]);
    const corruptPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from("not-a-valid-png-ihdr-chunk-data"),
    ]);

    const mockClient = {
      im: {
        messageResource: {
          get: async (req: { path: { file_key: string } }) => {
            if (req.path.file_key === "img_huge") {
              return hugePng;
            }
            if (req.path.file_key === "img_corrupt") {
              return corruptPng;
            }
            throw new Error("Unexpected key");
          },
        },
      },
    } as unknown as FeishuSdkClient;

    const imageProcessor = await createNodePiImages({ worker: false });

    // 1. Oversized 2400x2200 PNG is resized within 2000x2000 limits with resize notes
    const hugeParsed = parseFeishuMessageContent({
      messageType: "image",
      content: JSON.stringify({ image_key: "img_huge" }),
    });
    const hugeResult = await assembleBoundGroupMultimodalInput({
      client: mockClient,
      attachmentsDir,
      messageId: "om_huge_1",
      parsed: hugeParsed,
      imageProcessor,
    });
    const hugeBlocks = hugeResult.content as Array<TextContent | ImageContent>;
    const fittedImage = hugeBlocks.find((b): b is ImageContent => b.type === "image");
    expect(fittedImage).toBeDefined();
    const fittedBytes = Buffer.from(fittedImage!.data, "base64");
    if (fittedImage!.mimeType === "image/png") {
      const dims = readPngDimensions(fittedBytes);
      expect(dims.width).toBeLessThanOrEqual(2000);
      expect(dims.height).toBeLessThanOrEqual(2000);
    }
    const hugeTexts = hugeBlocks
      .filter((b): b is TextContent => b.type === "text")
      .map((b) => b.text);
    expect(hugeTexts[0]).toMatch(/^<attachment n="1" kind="image" mime="image\/png"/);
    expect(hugeTexts.at(-1)).toBe("</attachment>");
    // Resize note emitted between ImageContent and </attachment>
    expect(hugeTexts.length).toBe(3);
    expect(hugeTexts[1]).toContain("2400x2200");

    // 2. Corrupt PNG bytes emit diagnostic text note inside <attachment> with zero ImageContent
    const corruptParsed = parseFeishuMessageContent({
      messageType: "image",
      content: JSON.stringify({ image_key: "img_corrupt" }),
    });
    const corruptResult = await assembleBoundGroupMultimodalInput({
      client: mockClient,
      attachmentsDir,
      messageId: "om_corrupt_1",
      parsed: corruptParsed,
      imageProcessor,
    });
    const corruptBlocks = corruptResult.content as Array<TextContent | ImageContent>;
    expect(corruptBlocks.some((b) => b.type === "image")).toBe(false);
    const corruptTexts = corruptBlocks
      .filter((b): b is TextContent => b.type === "text")
      .map((b) => b.text);
    expect(corruptTexts[0]).toMatch(/^<attachment n="1" kind="image" mime="image\/png"/);
    expect(corruptTexts[1]).toContain("cannot be prepared");
    expect(corruptTexts[2]).toBe("</attachment>");
  });

  it("cleans up .part temp files and emits error attribute when Feishu download fails", async () => {
    const attachmentsDir = path.join(await makeTempDir(), "attachments");

    const mockClient = {
      im: {
        v1: {
          messageResource: {
            get: async (req: { path: { file_key: string } }) => {
              if (req.path.file_key === "file_stream_err") {
                return {
                  getReadableStream: () =>
                    new Readable({
                      read() {
                        this.push(Buffer.from("partial bytes"));
                        this.destroy(new Error("234001 file size exceeds 100 MB limit"));
                      },
                    }),
                };
              }
              return { code: 234001, msg: "file size exceeds limit" };
            },
          },
        },
      },
    } as unknown as FeishuSdkClient;

    const parsed = parseFeishuMessageContent({
      messageType: "post",
      content: JSON.stringify({
        content: [[{ tag: "text", text: "Check oversized archive" }]],
        files: [
          { file_key: "file_stream_err", file_name: "dump.tar.gz" },
          { file_key: "file_api_err", file_name: "video.mov" },
        ],
      }),
    });

    const result = await assembleBoundGroupMultimodalInput({
      client: mockClient,
      attachmentsDir,
      messageId: "om_err_1",
      parsed,
    });

    const text = result.plainTextSummary;
    expect(text).toContain(
      '<attachment n="1" kind="file" original_name="dump.tar.gz" error="234001 file size exceeds 100 MB limit"/>',
    );
    expect(text).toContain(
      '<attachment n="2" kind="file" original_name="video.mov" error="Feishu messageResource error (234001): file size exceeds limit"/>',
    );

    const filesOnDisk = await fs.readdir(attachmentsDir);
    expect(filesOnDisk).toEqual([]);
  });

  it("resolves CardKit 2.0 bot-card quotes via lookupBotCardSummary (beating upgrade placeholder), extracts third-party interactive AST, and distinguishes main-chat quote vs in-thread non-quote vs in-thread quote", async () => {
    const attachmentsDir = path.join(await makeTempDir(), "attachments");
    const mainImgPng = createSolidPng(20, 20, [255, 0, 128]);
    let messageGetCalls = 0;

    const mockClient = {
      im: {
        v1: {
          message: {
            get: async (req: { path: { message_id: string } }) => {
              messageGetCalls += 1;
              if (req.path.message_id === "om_bot_card_1") {
                return {
                  code: 0,
                  data: {
                    items: [
                      {
                        message_id: "om_bot_card_1",
                        msg_type: "interactive",
                        sender: { sender_type: "app", id: "ou_bot" },
                        body: {
                          content: JSON.stringify({
                            elements: [[{ tag: "text", text: FEISHU_CARD_UPGRADE_PLACEHOLDER }]],
                          }),
                        },
                      },
                    ],
                  },
                };
              }
              if (req.path.message_id === "om_third_party_card") {
                return {
                  code: 0,
                  data: {
                    items: [
                      {
                        message_id: "om_third_party_card",
                        msg_type: "interactive",
                        sender: { sender_type: "app", sender_name: "PagerBot" },
                        body: {
                          content: JSON.stringify({
                            header: { title: { tag: "plain_text", content: "Deployment Alert" } },
                            body: {
                              elements: [
                                { tag: "markdown", content: `${FEISHU_CARD_UPGRADE_PLACEHOLDER}\nService **api** latency spiked` },
                                {
                                  tag: "div",
                                  text: { tag: "lark_md", content: "Region: `us-east-1`" },
                                },
                                {
                                  tag: "table",
                                  columns: [
                                    { name: "metric", display_name: "Metric" },
                                    { name: "value", display_name: "Value" },
                                  ],
                                  rows: [{ metric: "p99", value: "840ms" }],
                                },
                              ],
                            },
                          }),
                        },
                      },
                    ],
                  },
                };
              }
              if (req.path.message_id === "om_main_img") {
                return {
                  code: 0,
                  data: {
                    items: [
                      {
                        message_id: "om_main_img",
                        msg_type: "image",
                        sender: { sender_type: "user", id: "ou_alice" },
                        body: {
                          content: JSON.stringify({ image_key: "img_main_shot" }),
                        },
                      },
                    ],
                  },
                };
              }
              if (req.path.message_id === "om_recalled") {
                return {
                  code: 0,
                  data: {
                    items: [
                      {
                        message_id: "om_recalled",
                        msg_type: "text",
                        deleted: true,
                        body: { content: JSON.stringify({ text: "This message was recalled" }) },
                      },
                    ],
                  },
                };
              }
              return { code: 0, data: { items: [] } };
            },
          },
          messageResource: {
            get: async (req: { path: { message_id: string; file_key: string } }) => {
              if (req.path.message_id === "om_main_img" && req.path.file_key === "img_main_shot") {
                return mainImgPng;
              }
              throw new Error(`Unexpected resource ${req.path.file_key}`);
            },
          },
        },
      },
    } as unknown as FeishuSdkClient;

    const imageProcessor = await createNodePiImages({ worker: false });

    // A. In-thread quote of SpecOvO CardKit 2.0 card (`parent_id !== root_id`) hits lookupBotCardSummary
    const botCardQuote = await assembleBoundGroupMultimodalInput({
      client: mockClient,
      attachmentsDir,
      messageId: "om_reply_1",
      rootMessageId: "om_thread_root",
      parentMessageId: "om_bot_card_1",
      isExistingThread: true,
      parsed: parseFeishuMessageContent({
        messageType: "text",
        content: JSON.stringify({ text: "Revise point 2" }),
      }),
      lookupBotCardSummary: (id) =>
        id === "om_bot_card_1"
          ? { markdown: "1. Add retry logic\n2. Keep `<timeout>` at 5s", senderName: "SpecOvO" }
          : undefined,
      botName: "SpecOvO",
    });

    expect(messageGetCalls).toBe(0); // Never hit Feishu message.get!
    expect(botCardQuote.hasMultimodalBlocks).toBe(true);
    expect(botCardQuote.content).toEqual([
      {
        type: "text",
        text: '<quote sender="SpecOvO">\n1. Add retry logic\n2. Keep `<timeout>` at 5s\n</quote>\n\nRevise point 2',
      },
    ]);
    expect(botCardQuote.plainTextSummary).not.toContain(FEISHU_CARD_UPGRADE_PLACEHOLDER);
    expect(botCardQuote.plainTextSummary).not.toContain("om_bot_card_1");

    // B. In-thread plain reply (`parent_id === root_id`) is NOT treated as an explicit quote
    const plainThreadReply = await assembleBoundGroupMultimodalInput({
      client: mockClient,
      attachmentsDir,
      messageId: "om_reply_2",
      rootMessageId: "om_thread_root",
      parentMessageId: "om_thread_root",
      isExistingThread: true,
      parsed: parseFeishuMessageContent({
        messageType: "text",
        content: JSON.stringify({ text: "Looks good to me" }),
      }),
    });
    expect(plainThreadReply.hasMultimodalBlocks).toBe(false);
    expect(plainThreadReply.content).toBe("Looks good to me");
    expect(messageGetCalls).toBe(0);

    // C. Third-party interactive card quote extracts AST (header, markdown, div, table) and strips upgrade placeholder
    const thirdPartyQuote = await assembleBoundGroupMultimodalInput({
      client: mockClient,
      attachmentsDir,
      messageId: "om_reply_3",
      rootMessageId: "om_thread_root",
      parentMessageId: "om_third_party_card",
      isExistingThread: true,
      parsed: parseFeishuMessageContent({
        messageType: "text",
        content: JSON.stringify({ text: "Investigate p99 regression" }),
      }),
    });
    expect(thirdPartyQuote.plainTextSummary).toContain('<quote sender="PagerBot">');
    expect(thirdPartyQuote.plainTextSummary).toContain("Deployment Alert");
    expect(thirdPartyQuote.plainTextSummary).toContain("Service **api** latency spiked");
    expect(thirdPartyQuote.plainTextSummary).toContain("Region: `us-east-1`");
    expect(thirdPartyQuote.plainTextSummary).toContain("| Metric | Value |");
    expect(thirdPartyQuote.plainTextSummary).toContain("| p99 | 840ms |");
    expect(thirdPartyQuote.plainTextSummary).not.toContain(FEISHU_CARD_UPGRADE_PLACEHOLDER);
    expect(thirdPartyQuote.plainTextSummary).toContain("Investigate p99 regression");

    // D. Main-chat quote of an unmentioned screenshot with `@SpecOvO` (`isExistingThread: false`, even if root_id === parent_id)
    const mainChatQuote = await assembleBoundGroupMultimodalInput({
      client: mockClient,
      attachmentsDir,
      messageId: "om_new_thread_msg",
      rootMessageId: "om_main_img",
      parentMessageId: "om_main_img",
      isExistingThread: false,
      parsed: parseFeishuMessageContent(
        {
          messageType: "text",
          content: JSON.stringify({ text: "@_user_1 fix this layout" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "SpecOvO" }],
        },
        "ou_bot",
      ),
      resolveMemberName: (id) => (id === "ou_alice" ? "Alice" : undefined),
      imageProcessor,
    });
    expect(mainChatQuote.hasMultimodalBlocks).toBe(true);
    const mainQuoteBlocks = mainChatQuote.content as Array<TextContent | ImageContent>;
    expect(mainQuoteBlocks.filter((b) => b.type === "image")).toHaveLength(1);
    const mainQuoteText = mainQuoteBlocks
      .filter((b): b is TextContent => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    expect(mainQuoteText).toContain('<quote sender="Alice">');
    expect(mainQuoteText).toContain('<attachment n="1" kind="image" mime="image/png"');
    expect(mainQuoteText).toContain("</attachment>\n</quote>");
    expect(mainQuoteText).toContain("fix this layout");
    expect(mainQuoteText).not.toContain("ou_alice");
    expect(mainQuoteText).not.toContain("om_main_img");

    // E. Recalled quoted message degrades silently to plain text
    const recalledQuote = await assembleBoundGroupMultimodalInput({
      client: mockClient,
      attachmentsDir,
      messageId: "om_reply_recalled",
      rootMessageId: "om_thread_root",
      parentMessageId: "om_recalled",
      isExistingThread: true,
      parsed: parseFeishuMessageContent({
        messageType: "text",
        content: JSON.stringify({ text: "Never mind that" }),
      }),
    });
    expect(recalledQuote.hasMultimodalBlocks).toBe(false);
    expect(recalledQuote.content).toBe("Never mind that");
  });

  it("shares a single sequential attachment counter across offline missed messages via assembleSingleFeishuMessageBlocks and validates magic-byte + XML helpers", async () => {
    const attachmentsDir = path.join(await makeTempDir(), "attachments");
    const png1 = createSolidPng(16, 16, [10, 200, 10]);
    const bmpBuf = createValidBmp(4, 4);

    // Verify magic-byte detection across all 5 raster formats + non-raster rejection
    expect(detectRasterImageMagic(png1)?.mime).toBe("image/png");
    expect(detectRasterImageMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))?.mime).toBe("image/jpeg");
    expect(detectRasterImageMagic(Buffer.from("GIF89a\x01\x00\x01\x00"))?.mime).toBe("image/gif");
    expect(detectRasterImageMagic(Buffer.from("RIFF\x24\x00\x00\x00WEBP"))?.mime).toBe("image/webp");
    expect(detectRasterImageMagic(bmpBuf, bmpBuf.length)?.mime).toBe("image/bmp");
    expect(detectRasterImageMagic(Buffer.from("BM: plain text note, not a bitmap"))).toBeUndefined();
    expect(detectRasterImageMagic(Buffer.from("<svg></svg>"))).toBeUndefined();

    // Verify XML attribute escaping
    expect(escapeXmlAttribute('a&b "c" <d>\r\n\t\x00\x07')).toBe(
      "a&amp;b &quot;c&quot; &lt;d&gt;&#13;&#10;&#9;",
    );

    // Verify i18n_elements interactive AST extraction
    expect(
      extractInteractiveCardText({
        i18n_elements: {
          zh_cn: [
            { tag: "markdown", content: "Build succeeded" },
            { tag: "plain_text", content: FEISHU_CARD_UPGRADE_PLACEHOLDER },
          ],
        },
      }),
    ).toBe("Build succeeded");

    // Verify shared counter across two offline missed messages
    const mockClient = {
      im: {
        v1: {
          messageResource: {
            get: async (req: { path: { file_key: string } }) => {
              if (req.path.file_key === "img_offline_1") {
                return png1;
              }
              if (req.path.file_key === "file_offline_2") {
                return Buffer.from("log line 1\n", "utf8");
              }
              throw new Error(`Unexpected ${req.path.file_key}`);
            },
          },
        },
      },
    } as unknown as FeishuSdkClient;

    const imageProcessor = await createNodePiImages({ worker: false });
    const sharedCounter = { next: 1 };

    const msg1 = await assembleSingleFeishuMessageBlocks({
      client: mockClient,
      attachmentsDir,
      messageId: "om_offline_1",
      rootMessageId: "om_root",
      isExistingThread: true,
      parsed: parseFeishuMessageContent({
        messageType: "image",
        content: JSON.stringify({ image_key: "img_offline_1" }),
      }),
      imageProcessor,
      counter: sharedCounter,
    });

    const msg2 = await assembleSingleFeishuMessageBlocks({
      client: mockClient,
      attachmentsDir,
      messageId: "om_offline_2",
      rootMessageId: "om_root",
      isExistingThread: true,
      parsed: parseFeishuMessageContent({
        messageType: "file",
        content: JSON.stringify({ file_key: "file_offline_2", file_name: "app.log" }),
      }),
      imageProcessor,
      counter: sharedCounter,
    });

    expect(msg1.plainTextSummary).toContain('<attachment n="1" kind="image"');
    expect(msg2.plainTextSummary).toContain('<attachment n="2" kind="file" original_name="app.log"');
    expect(sharedCounter.next).toBe(3);

    // Ensure deterministic SHA-256 hash matches specification
    const expectedHash = crypto
      .createHash("sha256")
      .update("om_offline_1:img_offline_1")
      .digest("hex")
      .slice(0, 8);
    expect(computeAttachmentHash8("om_offline_1", "img_offline_1")).toBe(expectedHash);
  });

  it("increments shared attachment counter n=1..k across quoted post attachments and reply attachments, and converts BMP files to inline PNG", async () => {
    const attachmentsDir = path.join(await makeTempDir(), "attachments");
    const quotedPng = createSolidPng(18, 18, [120, 60, 200]);
    const replyBmp = createValidBmp(4, 4);

    const mockClient = {
      im: {
        v1: {
          message: {
            get: async (req: { path: { message_id: string } }) => {
              if (req.path.message_id === "om_quoted_post") {
                return {
                  code: 0,
                  data: {
                    items: [
                      {
                        message_id: "om_quoted_post",
                        msg_type: "post",
                        sender: { sender_type: "user", id: "ou_bob" },
                        body: {
                          content: JSON.stringify({
                            content: [
                              [{ tag: "text", text: "Baseline design" }],
                              [{ tag: "img", image_key: "img_quoted_1" }],
                            ],
                          }),
                        },
                      },
                    ],
                  },
                };
              }
              return { code: 0, data: { items: [] } };
            },
          },
          messageResource: {
            get: async (req: { path: { message_id: string; file_key: string } }) => {
              if (req.path.message_id === "om_quoted_post" && req.path.file_key === "img_quoted_1") {
                return quotedPng;
              }
              if (req.path.message_id === "om_reply_bmp" && req.path.file_key === "file_bmp_2") {
                return replyBmp;
              }
              throw new Error(`Unexpected resource ${req.path.message_id}:${req.path.file_key}`);
            },
          },
        },
      },
    } as unknown as FeishuSdkClient;

    const parsed = parseFeishuMessageContent({
      messageType: "file",
      content: JSON.stringify({ file_key: "file_bmp_2", file_name: "capture.bmp" }),
    });

    const result = await assembleBoundGroupMultimodalInput({
      client: mockClient,
      attachmentsDir,
      messageId: "om_reply_bmp",
      rootMessageId: "om_thread_root",
      parentMessageId: "om_quoted_post",
      isExistingThread: true,
      parsed,
      resolveMemberName: (id) => (id === "ou_bob" ? "Bob" : undefined),
    });

    expect(result.hasMultimodalBlocks).toBe(true);
    expect(result.nextCounter).toBe(3);

    const blocks = result.content as Array<TextContent | ImageContent>;
    const images = blocks.filter((b): b is ImageContent => b.type === "image");
    expect(images).toHaveLength(2);
    expect(images[0]?.mimeType).toBe("image/png");
    expect(images[1]?.mimeType).toBe("image/png"); // BMP converted to inline PNG by fitImage

    const joined = blocks
      .filter((b): b is TextContent => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    expect(joined).toContain('<quote sender="Bob">');
    expect(joined).toContain("Baseline design");
    expect(joined).toContain('<attachment n="1" kind="image" mime="image/png"');
    expect(joined).toContain("</quote>");
    expect(joined).toContain('<attachment n="2" kind="image" original_name="capture.bmp" mime="image/bmp"');
    expect(joined.indexOf('<attachment n="1"')).toBeLessThan(joined.indexOf("</quote>"));
    expect(joined.indexOf("</quote>")).toBeLessThan(joined.indexOf('<attachment n="2"'));
  });

  it("extracts titles and URLs from Feishu Cloud Doc interactive share cards (direct in-thread and quoted in main chat) while rejecting unsafe schemes, upgrade-only placeholders, and bot-sent cards", async () => {
    const attachmentsDir = path.join(await makeTempDir(), "attachments");

    // 1. Card with card_link + duplicate button multi_url + div.extra link + unsafe javascript: button
    const docShareCardPayload = {
      card_link: {
        url: "https://acme.feishu.cn/docx/doxcn123456",
        pc_url: "https://acme.feishu.cn/docx/doxcn123456",
      },
      header: {
        title: { tag: "plain_text", content: "API PRD v2" },
        subtitle: { tag: "plain_text", content: "Shared Feishu Cloud Doc" },
      },
      elements: [
        {
          tag: "div",
          text: { tag: "lark_md", content: `${FEISHU_CARD_UPGRADE_PLACEHOLDER}\nOwner: Zaber` },
          extra: {
            tag: "button",
            text: { tag: "plain_text", content: "查看电子表格" },
            multi_url: { url: "https://acme.feishu.cn/sheets/shtcn987654" },
          },
        },
        {
          tag: "action",
          actions: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "打开文档" },
              multi_url: { url: "https://acme.feishu.cn/docx/doxcn123456" },
            },
            {
              tag: "button",
              text: { tag: "plain_text", content: "Callback Only" },
              value: { action: "approve" },
            },
            {
              tag: "button",
              text: { tag: "plain_text", content: "Malicious" },
              url: "javascript:alert(1)",
            },
          ],
        },
      ],
    };

    const parsedShare = parseFeishuMessageContent({
      messageType: "interactive",
      content: JSON.stringify(docShareCardPayload),
    });

    expect(parsedShare.cleanText).toContain("API PRD v2");
    expect(parsedShare.cleanText).toContain("Shared Feishu Cloud Doc");
    expect(parsedShare.cleanText).toContain("Owner: Zaber");
    expect(parsedShare.cleanText).toContain("[查看电子表格](https://acme.feishu.cn/sheets/shtcn987654)");
    expect(parsedShare.cleanText).toContain("[打开文档](https://acme.feishu.cn/docx/doxcn123456)");
    expect(parsedShare.cleanText).not.toContain(FEISHU_CARD_UPGRADE_PLACEHOLDER);
    expect(parsedShare.cleanText).not.toContain("Callback Only");
    expect(parsedShare.cleanText).not.toContain("javascript:");
    // Deduplicated: `doxcn123456` appears once (from button link), not duplicated by `card_link`!
    expect(parsedShare.cleanText.split("https://acme.feishu.cn/docx/doxcn123456")).toHaveLength(2);

    // 2. Card carrying only `card_link` (or Card 2.0 `behaviors` `open_url`) without an inner button still emits the URL!
    const cardLinkOnlyParsed = parseFeishuMessageContent({
      messageType: "interactive",
      content: JSON.stringify({
        i18n_header: {
          zh_cn: { title: { tag: "plain_text", content: "架构知识库" } },
        },
        card_link: { pc_url: "https://acme.feishu.cn/wiki/wikcnABCDEF" },
        body: {
          elements: [
            {
              tag: "interactive_container",
              behaviors: [{ type: "open_url", default_url: "https://acme.feishu.cn/base/bascn777" }],
              elements: [{ tag: "markdown", content: "多维表格入口" }],
            },
          ],
        },
      }),
    });
    expect(cardLinkOnlyParsed.cleanText).toContain("架构知识库");
    expect(cardLinkOnlyParsed.cleanText).toContain("https://acme.feishu.cn/wiki/wikcnABCDEF");
    expect(cardLinkOnlyParsed.cleanText).toContain("https://acme.feishu.cn/base/bascn777");

    // 2b. Deferred container `card_link` is NOT suppressed when an earlier markdown link only shares a URL prefix!
    const prefixCollisionParsed = parseFeishuMessageContent({
      messageType: "interactive",
      content: JSON.stringify({
        header: { title: { tag: "plain_text", content: "Overview Doc" } },
        card_link: { url: "https://acme.feishu.cn/docx/abc" },
        elements: [
          { tag: "markdown", content: "Appendix: https://acme.feishu.cn/docx/abc/sub" },
        ],
      }),
    });
    expect(prefixCollisionParsed.cleanText).toContain("https://acme.feishu.cn/docx/abc/sub");
    expect(prefixCollisionParsed.cleanText).toContain("\nhttps://acme.feishu.cn/docx/abc");

    // 3. Upgrade-placeholder-only interactive card yields empty text and is ignored by FeishuThreadRouter
    const routedTurns: RoutedOrchestratorTurn[] = [];
    const router = new FeishuThreadRouter({
      store: {
        readFeishuConfig: async () => ({
          appId: "cli_test",
          appSecretEnvVar: "FEISHU_APP_SECRET",
          botOpenId: "ou_bot",
          domain: "feishu",
          globalAdmins: [],
        }),
        getProject: async () => ({
          name: "demo",
          repoPath: "/tmp/demo",
          chatId: "oc_demo",
          maintainers: ["ou_alice"],
          members: [],
          initialized: true,
        }),
        findProjectByChatId: async () => undefined,
        listProjects: async () => [],
        updateProjectRoles: async () => undefined,
      },
      roleSync: {
        resolveUserRole: async () => "Maintainer",
        getKnownMemberName: () => "Alice",
      } as never,
      getClient: () => undefined,
      onOrchestratorTurn: (turn) => {
        routedTurns.push(turn);
      },
    });
    router.seedActiveThread("demo", "omt_active_1", "om_root_1");

    const upgradeOnlyOutcome = await router.handleIncomingMessage("demo", {
      event_id: "evt_upg_1",
      sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
      message: {
        message_id: "om_upg_1",
        root_id: "om_root_1",
        thread_id: "omt_active_1",
        chat_id: "oc_demo",
        chat_type: "group",
        message_type: "interactive",
        content: JSON.stringify({
          elements: [[{ tag: "text", text: FEISHU_CARD_UPGRADE_PLACEHOLDER }]],
        }),
      },
    });
    expect(upgradeOnlyOutcome.kind).toBe("ignored_unsupported_or_empty");

    const botSenderOutcome = await router.handleIncomingMessage("demo", {
      event_id: "evt_bot_1",
      sender: { sender_id: { open_id: "ou_other_bot" }, sender_type: "bot" },
      message: {
        message_id: "om_bot_share_1",
        root_id: "om_root_1",
        thread_id: "omt_active_1",
        chat_id: "oc_demo",
        chat_type: "group",
        message_type: "interactive",
        content: JSON.stringify(docShareCardPayload),
      },
    });
    expect(botSenderOutcome.kind).toBe("ignored_self_or_bot");

    const humanShareInThreadOutcome = await router.handleIncomingMessage("demo", {
      event_id: "evt_share_1",
      sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
      message: {
        message_id: "om_human_share_1",
        root_id: "om_root_1",
        thread_id: "omt_active_1",
        chat_id: "oc_demo",
        chat_type: "group",
        message_type: "interactive",
        content: JSON.stringify(docShareCardPayload),
      },
    });
    expect(humanShareInThreadOutcome.kind).toBe("routed_to_orchestrator");
    expect(routedTurns).toHaveLength(1);
    expect(routedTurns[0]?.text).toContain("https://acme.feishu.cn/docx/doxcn123456");

    // 4. Quoting a shared Cloud Doc interactive card in main chat preserves both title and URL inside <quote>!
    const mockQuoteClient = {
      im: {
        v1: {
          message: {
            get: async () => ({
              code: 0,
              data: {
                items: [
                  {
                    message_id: "om_shared_doc_main",
                    msg_type: "interactive",
                    sender: { sender_type: "user", id: "ou_alice" },
                    body: { content: JSON.stringify(docShareCardPayload) },
                  },
                ],
              },
            }),
          },
        },
      },
    } as unknown as FeishuSdkClient;

    const quotedResult = await assembleBoundGroupMultimodalInput({
      client: mockQuoteClient,
      attachmentsDir,
      messageId: "om_new_thread_1",
      parentMessageId: "om_shared_doc_main",
      isExistingThread: false,
      parsed: parseFeishuMessageContent(
        {
          messageType: "text",
          content: JSON.stringify({ text: "@_user_1 按这篇文档整理接口" }),
          mentions: [{ key: "@_user_1", id: "ou_bot", name: "SpecOvO" }],
        },
        "ou_bot",
      ),
      resolveMemberName: (id) => (id === "ou_alice" ? "Alice" : undefined),
    });

    expect(Array.isArray(quotedResult.content)).toBe(true);
    expect(quotedResult.content).toHaveLength(1);
    const quotedBlock = (quotedResult.content as Array<{ type: string; text?: string }>)[0]!;
    expect(quotedBlock.type).toBe("text");
    expect(quotedBlock.text).toContain('<quote sender="Alice">');
    expect(quotedBlock.text).toContain("API PRD v2");
    expect(quotedBlock.text).toContain("https://acme.feishu.cn/docx/doxcn123456");
    expect(quotedBlock.text).toContain("</quote>\n\n按这篇文档整理接口");
    expect(quotedResult.plainTextSummary).toBe(quotedBlock.text);
  });
});

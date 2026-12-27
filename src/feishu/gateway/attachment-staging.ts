import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Api, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import type { UserInput } from "@earendil-works/pi-durable";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { imageLimits, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import type {
  FeishuAttachmentSourceType,
  FeishuSdkClient,
  ParsedFeishuAttachmentRef,
} from "../types.js";
import {
  parseFeishuMessageContent,
  type ParsedFeishuMessageContent,
} from "./message-parser.js";

/**
 * Feishu CardKit 2.0 upgrade placeholder returned by `im.v1.message.get` for modern interactive cards.
 */
export const FEISHU_CARD_UPGRADE_PLACEHOLDER = "请升级至最新版本客户端，以查看内容";

const FEISHU_CARD_UPGRADE_PLACEHOLDERS = new Set<string>([
  FEISHU_CARD_UPGRADE_PLACEHOLDER,
  "Please update to the latest version to view the content",
  "Please upgrade to the latest version to view the content",
]);

const RECALLED_MESSAGE_MARKERS = new Set<string>([
  "This message was recalled",
  "该消息已撤回",
]);

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  svg: "image/svg+xml",
  pdf: "application/pdf",
  json: "application/json",
  jsonc: "application/json",
  sql: "application/sql",
  txt: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  ts: "text/typescript",
  mts: "text/typescript",
  cts: "text/typescript",
  tsx: "text/plain",
  jsx: "text/plain",
  py: "text/x-python",
  rs: "text/x-rust",
  go: "text/x-go",
  java: "text/x-java-source",
  sh: "text/x-shellscript",
  bash: "text/x-shellscript",
  zsh: "text/x-shellscript",
  yaml: "application/yaml",
  yml: "application/yaml",
  toml: "application/toml",
  zip: "application/zip",
  gz: "application/gzip",
  tgz: "application/gzip",
  tar: "application/x-tar",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const CONTENT_TYPE_EXT_MAP: Readonly<Record<string, string>> = {
  "application/pdf": "pdf",
  "application/json": "json",
  "application/sql": "sql",
  "application/zip": "zip",
  "application/gzip": "gz",
  "application/xml": "xml",
  "image/svg+xml": "svg",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "text/html": "html",
  "text/css": "css",
  "text/javascript": "js",
};

let defaultNodeImageProcessorPromise: Promise<ImageProcessor> | undefined;

async function getDefaultNodeImageProcessor(): Promise<ImageProcessor> {
  if (!defaultNodeImageProcessorPromise) {
    defaultNodeImageProcessorPromise = createNodePiImages().catch((err) => {
      defaultNodeImageProcessorPromise = undefined;
      throw err;
    });
  }
  return defaultNodeImageProcessorPromise;
}

export interface BotCardSummaryLookupResult {
  readonly markdown: string;
  readonly senderName?: string;
}

export interface AttachmentSequenceCounter {
  next: number;
}

export interface AssembleBoundGroupMultimodalInputParams {
  readonly client?: FeishuSdkClient;
  readonly attachmentsDir: string;
  readonly messageId: string;
  readonly rootMessageId?: string;
  readonly parentMessageId?: string;
  /**
   * True when the incoming message belongs to an already-existing thread (`!turn.isNewThread`).
   * When omitted, inferred as `Boolean(rootMessageId && rootMessageId !== messageId)`.
   */
  readonly isExistingThread?: boolean;
  readonly parsed: ParsedFeishuMessageContent;
  readonly model?: Model<Api>;
  readonly imageProcessor?: ImageProcessor;
  readonly lookupBotCardSummary?: (
    msgId: string,
  ) => BotCardSummaryLookupResult | undefined | Promise<BotCardSummaryLookupResult | undefined>;
  readonly resolveMemberName?: (
    openId: string,
  ) => string | undefined | Promise<string | undefined>;
  readonly botOpenId?: string;
  readonly botName?: string;
  readonly counterStart?: number;
}

export interface AssembleSingleFeishuMessageBlocksParams
  extends Omit<AssembleBoundGroupMultimodalInputParams, "counterStart"> {
  readonly counter: AttachmentSequenceCounter;
}

export interface AssembledFeishuMessageBlocks {
  readonly blocks: Array<TextContent | ImageContent>;
  readonly plainTextSummary: string;
  readonly hasMultimodalBlocks: boolean;
  readonly hasQuote: boolean;
  readonly hasAttachments: boolean;
}

export interface AssembledMultimodalInput {
  readonly content: UserInput;
  readonly plainTextSummary: string;
  readonly hasMultimodalBlocks: boolean;
  readonly nextCounter: number;
}

export interface DetectedRasterImage {
  readonly mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/bmp";
  readonly ext: "png" | "jpg" | "gif" | "webp" | "bmp";
}

/**
 * Escapes XML attribute values cleanly (`&`, `"`, `<`, `>`, `\r`, `\n`, `\t`),
 * stripping NUL and remaining C0/DEL control characters.
 */
export function escapeXmlAttribute(value: string): string {
  return value
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r/g, "&#13;")
    .replace(/\n/g, "&#10;")
    .replace(/\t/g, "&#9;");
}

/**
 * Deterministic 8-hex prefix derived from `sha256("${sourceMessageId}:${resourceKey}")`.
 */
export function computeAttachmentHash8(sourceMessageId: string, resourceKey: string): string {
  return crypto
    .createHash("sha256")
    .update(`${sourceMessageId}:${resourceKey}`)
    .digest("hex")
    .slice(0, 8);
}

/**
 * Detects supported raster image formats purely from leading magic bytes:
 * PNG, JPEG, GIF (`GIF87a`/`GIF89a`), WebP (`RIFF....WEBP`), and BMP (`42 4D` with valid file size header).
 */
export function detectRasterImageMagic(
  header: Uint8Array,
  actualFileSize?: number,
): DetectedRasterImage | undefined {
  if (
    header.length >= PNG_MAGIC.length &&
    PNG_MAGIC.every((byte, idx) => header[idx] === byte)
  ) {
    return { mime: "image/png", ext: "png" };
  }

  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }

  if (header.length >= 6) {
    const gifSig = Buffer.from(header.subarray(0, 6)).toString("ascii");
    if (gifSig === "GIF87a" || gifSig === "GIF89a") {
      return { mime: "image/gif", ext: "gif" };
    }
  }

  if (header.length >= 12) {
    const riff = Buffer.from(header.subarray(0, 4)).toString("ascii");
    const webp = Buffer.from(header.subarray(8, 12)).toString("ascii");
    if (riff === "RIFF" && webp === "WEBP") {
      return { mime: "image/webp", ext: "webp" };
    }
  }

  if (header.length >= 14 && header[0] === 0x42 && header[1] === 0x4d) {
    const view = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
    const declaredSize = view.readUInt32LE(2);
    const reserved1 = view.readUInt16LE(6);
    const reserved2 = view.readUInt16LE(8);
    const pixelDataOffset = view.readUInt32LE(10);
    const sizeMatches =
      actualFileSize === undefined ||
      declaredSize === actualFileSize ||
      (actualFileSize >= 26 && declaredSize <= actualFileSize);
    if (
      reserved1 === 0 &&
      reserved2 === 0 &&
      declaredSize >= 26 &&
      pixelDataOffset >= 26 &&
      pixelDataOffset < declaredSize &&
      sizeMatches
    ) {
      return { mime: "image/bmp", ext: "bmp" };
    }
  }

  return undefined;
}

function sanitizeSenderDisplayName(name?: string): string | undefined {
  if (!name) {
    return undefined;
  }
  const cleaned = name.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!cleaned) {
    return undefined;
  }
  if (/^(?:ou|om|oc|on)_[A-Za-z0-9_-]+$/.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

function sanitizeErrorReason(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error);
  const singleLine = raw
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!singleLine) {
    return "Failed to download attachment from Feishu";
  }
  return singleLine.length > 240 ? `${singleLine.slice(0, 237)}...` : singleLine;
}

function normalizeContentTypeHeader(headers: unknown): string | undefined {
  if (!headers || typeof headers !== "object") {
    return undefined;
  }
  const record = headers as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() !== "content-type") {
      continue;
    }
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw === "string") {
      const base = raw.split(";")[0]?.trim().toLowerCase();
      if (base) {
        return base;
      }
    }
  }
  return undefined;
}

function sanitizeExtensionFromName(originalName?: string): string | undefined {
  if (!originalName) {
    return undefined;
  }
  const ext = path.extname(originalName).replace(/^\./, "").toLowerCase();
  if (/^[a-z0-9]{1,12}$/.test(ext)) {
    return ext;
  }
  return undefined;
}

function resolveFileExtAndMime(
  originalName: string | undefined,
  headerContentType: string | undefined,
  existingFilename?: string,
): { readonly ext: string; readonly mime: string } {
  const extFromExisting = existingFilename ? sanitizeExtensionFromName(existingFilename) : undefined;
  const extFromName = sanitizeExtensionFromName(originalName);
  const extFromHeader = headerContentType ? CONTENT_TYPE_EXT_MAP[headerContentType] : undefined;
  const ext = extFromExisting ?? extFromName ?? extFromHeader ?? "bin";

  const mimeFromExt =
    (extFromName ? EXTENSION_MIME_MAP[extFromName] : undefined) ??
    EXTENSION_MIME_MAP[ext];
  const mime =
    mimeFromExt ??
    (headerContentType && headerContentType !== "application/octet-stream"
      ? headerContentType
      : undefined) ??
    "application/octet-stream";

  return { ext, mime };
}

async function readLeadingBytes(filePath: string, length: number): Promise<Buffer> {
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

type FeishuMessageResourceGetFn = (payload: {
  readonly path: {
    readonly message_id: string;
    readonly file_key: string;
  };
  readonly params: {
    readonly type: FeishuAttachmentSourceType;
  };
}) => Promise<unknown>;

interface FeishuMessageGetItem {
  readonly message_id?: string;
  readonly root_id?: string;
  readonly parent_id?: string;
  readonly msg_type?: string;
  readonly message_type?: string;
  readonly deleted?: boolean;
  readonly sender?: {
    readonly id?: string;
    readonly sender_type?: string;
    readonly sender_name?: string;
    readonly sender_id?: {
      readonly open_id?: string;
    };
  };
  readonly body?: {
    readonly content?: string;
  };
  readonly content?: string;
  readonly mentions?: ReadonlyArray<{
    readonly key?: string;
    readonly id?: string | { readonly open_id?: string };
    readonly name?: string;
  }>;
}

interface FeishuMessageGetResponse {
  readonly code?: number;
  readonly msg?: string;
  readonly data?: {
    readonly items?: readonly FeishuMessageGetItem[];
  };
}

type FeishuMessageGetFn = (payload: {
  readonly path: { readonly message_id: string };
  readonly params?: {
    readonly user_id_type?: "open_id" | "user_id" | "union_id";
  };
}) => Promise<FeishuMessageGetResponse>;

function resolveMessageResourceGetFn(
  client: FeishuSdkClient | undefined,
): FeishuMessageResourceGetFn | undefined {
  if (!client) {
    return undefined;
  }
  const imAny = (client as unknown as {
    im?: {
      v1?: { messageResource?: { get?: FeishuMessageResourceGetFn } };
      messageResource?: { get?: FeishuMessageResourceGetFn };
    };
  }).im;
  if (typeof imAny?.v1?.messageResource?.get === "function") {
    return imAny.v1.messageResource.get.bind(imAny.v1.messageResource);
  }
  if (typeof imAny?.messageResource?.get === "function") {
    return imAny.messageResource.get.bind(imAny.messageResource);
  }
  return undefined;
}

function resolveMessageGetFn(
  client: FeishuSdkClient | undefined,
): FeishuMessageGetFn | undefined {
  if (!client) {
    return undefined;
  }
  const imAny = (client as unknown as {
    im?: {
      v1?: { message?: { get?: FeishuMessageGetFn } };
      message?: { get?: FeishuMessageGetFn };
    };
  }).im;
  if (typeof imAny?.v1?.message?.get === "function") {
    return imAny.v1.message.get.bind(imAny.v1.message);
  }
  if (typeof imAny?.message?.get === "function") {
    return imAny.message.get.bind(imAny.message);
  }
  return undefined;
}

function isNodeReadableLike(value: unknown): value is Readable {
  return (
    value instanceof Readable ||
    (Boolean(value) &&
      typeof value === "object" &&
      typeof (value as { pipe?: unknown }).pipe === "function")
  );
}

function isWebReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as { getReader?: unknown }).getReader === "function"
  );
}

async function writeResourceResponseToPartFile(
  response: unknown,
  partPath: string,
): Promise<{ readonly headerContentType?: string }> {
  if (response === null || response === undefined) {
    throw new Error("Feishu returned an empty attachment response");
  }

  // Unwrap `{ headers, getReadableStream, writeFile, data, code, msg }` SDK shapes.
  if (typeof response === "object" && !Buffer.isBuffer(response) && !(response instanceof Uint8Array)) {
    const rec = response as Record<string, unknown>;
    const headerContentType = normalizeContentTypeHeader(rec.headers);

    if (typeof rec.code === "number" && rec.code !== 0) {
      const detail = typeof rec.msg === "string" && rec.msg.trim() ? rec.msg.trim() : "request failed";
      throw new Error(`Feishu messageResource error (${rec.code}): ${detail}`);
    }

    if (typeof rec.getReadableStream === "function") {
      const stream = (rec.getReadableStream as () => unknown)();
      if (isNodeReadableLike(stream)) {
        await pipeline(stream, fsSync.createWriteStream(partPath, { mode: 0o600 }));
        return { ...(headerContentType ? { headerContentType } : {}) };
      }
      if (isWebReadableStream(stream)) {
        const nodeStream = Readable.fromWeb(stream as unknown as import("node:stream/web").ReadableStream);
        await pipeline(nodeStream, fsSync.createWriteStream(partPath, { mode: 0o600 }));
        return { ...(headerContentType ? { headerContentType } : {}) };
      }
    }

    if (typeof rec.writeFile === "function") {
      await (rec.writeFile as (targetPath: string) => Promise<unknown>)(partPath);
      await fs.chmod(partPath, 0o600).catch(() => {});
      return { ...(headerContentType ? { headerContentType } : {}) };
    }

    if (isNodeReadableLike(response)) {
      await pipeline(response, fsSync.createWriteStream(partPath, { mode: 0o600 }));
      return { ...(headerContentType ? { headerContentType } : {}) };
    }

    if (isWebReadableStream(response)) {
      const nodeStream = Readable.fromWeb(response as unknown as import("node:stream/web").ReadableStream);
      await pipeline(nodeStream, fsSync.createWriteStream(partPath, { mode: 0o600 }));
      return { ...(headerContentType ? { headerContentType } : {}) };
    }

    if (rec.data !== undefined) {
      const nested = await writeResourceResponseToPartFile(rec.data, partPath);
      return {
        ...(headerContentType ?? nested.headerContentType
          ? { headerContentType: headerContentType ?? nested.headerContentType }
          : {}),
      };
    }

    if (response instanceof ArrayBuffer) {
      await fs.writeFile(partPath, Buffer.from(response), { mode: 0o600 });
      return {};
    }

    throw new Error("Unsupported Feishu messageResource response format");
  }

  if (Buffer.isBuffer(response)) {
    await fs.writeFile(partPath, response, { mode: 0o600 });
    return {};
  }

  if (response instanceof Uint8Array) {
    await fs.writeFile(partPath, response, { mode: 0o600 });
    return {};
  }

  throw new Error("Unsupported Feishu messageResource response format");
}

async function findExistingStagedFile(
  attachmentsDir: string,
  hash8: string,
): Promise<string | undefined> {
  let entries: string[];
  try {
    entries = await fs.readdir(attachmentsDir);
  } catch {
    return undefined;
  }
  const imgPrefix = `img-${hash8}.`;
  const filePrefix = `file-${hash8}.`;
  for (const entry of entries) {
    if (!entry.startsWith(imgPrefix) && !entry.startsWith(filePrefix)) {
      continue;
    }
    const candidate = path.join(attachmentsDir, entry);
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) {
        return candidate;
      }
    } catch {
      // Ignore concurrent deletion or unreadable entry.
    }
  }
  return undefined;
}

interface StagedAttachmentDiskResult {
  readonly ok: true;
  readonly finalPath: string;
  readonly fileSize: number;
  readonly rasterImage?: DetectedRasterImage;
  readonly mime: string;
}

interface StagedAttachmentErrorResult {
  readonly ok: false;
  readonly error: string;
}

async function stageAttachmentToDisk(params: {
  readonly client?: FeishuSdkClient;
  readonly attachmentsDir: string;
  readonly sourceMessageId: string;
  readonly attachment: ParsedFeishuAttachmentRef;
}): Promise<StagedAttachmentDiskResult | StagedAttachmentErrorResult> {
  const resolvedDir = path.resolve(params.attachmentsDir);
  await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 });

  const hash8 = computeAttachmentHash8(params.sourceMessageId, params.attachment.resourceKey);

  // Check for an already-finalized file on disk before calling Feishu's API.
  const existingPath = await findExistingStagedFile(resolvedDir, hash8);
  if (existingPath) {
    const stat = await fs.stat(existingPath);
    const header = await readLeadingBytes(existingPath, 32);
    const rasterImage = detectRasterImageMagic(header, stat.size);
    const mime = rasterImage
      ? rasterImage.mime
      : resolveFileExtAndMime(params.attachment.originalName, undefined, path.basename(existingPath)).mime;
    return {
      ok: true,
      finalPath: existingPath,
      fileSize: stat.size,
      ...(rasterImage ? { rasterImage } : {}),
      mime,
    };
  }

  const getResource = resolveMessageResourceGetFn(params.client);
  if (!getResource) {
    return {
      ok: false,
      error: "Feishu messageResource client is unavailable",
    };
  }

  const randomHex = crypto.randomBytes(6).toString("hex");
  const partPath = path.join(resolvedDir, `.part-${hash8}-${randomHex}`);

  try {
    const response = await getResource({
      path: {
        message_id: params.sourceMessageId,
        file_key: params.attachment.resourceKey,
      },
      params: {
        type: params.attachment.sourceType,
      },
    });

    const { headerContentType } = await writeResourceResponseToPartFile(response, partPath);
    const stat = await fs.stat(partPath);
    const header = await readLeadingBytes(partPath, 32);
    const rasterImage = detectRasterImageMagic(header, stat.size);

    const { ext, mime } = rasterImage
      ? { ext: rasterImage.ext, mime: rasterImage.mime }
      : resolveFileExtAndMime(params.attachment.originalName, headerContentType);

    const finalFilename = rasterImage ? `img-${hash8}.${ext}` : `file-${hash8}.${ext}`;
    const finalPath = path.join(resolvedDir, finalFilename);
    if (path.dirname(finalPath) !== resolvedDir) {
      throw new Error("Resolved attachment path escapes attachmentsDir");
    }

    await fs.rename(partPath, finalPath);
    return {
      ok: true,
      finalPath,
      fileSize: stat.size,
      ...(rasterImage ? { rasterImage } : {}),
      mime,
    };
  } catch (error) {
    await fs.unlink(partPath).catch(() => {});
    return {
      ok: false,
      error: sanitizeErrorReason(error),
    };
  }
}

async function buildAttachmentBlocks(params: {
  readonly client?: FeishuSdkClient;
  readonly attachmentsDir: string;
  readonly sourceMessageId: string;
  readonly attachment: ParsedFeishuAttachmentRef;
  readonly n: number;
  readonly model?: Model<Api>;
  readonly imageProcessor?: ImageProcessor;
}): Promise<{ readonly blocks: Array<TextContent | ImageContent>; readonly summaryText: string }> {
  const originalNameAttr = params.attachment.originalName
    ? ` original_name="${escapeXmlAttribute(params.attachment.originalName)}"`
    : "";

  const staged = await stageAttachmentToDisk({
    client: params.client,
    attachmentsDir: params.attachmentsDir,
    sourceMessageId: params.sourceMessageId,
    attachment: params.attachment,
  });

  if (!staged.ok) {
    const tag = `<attachment n="${params.n}" kind="file"${originalNameAttr} error="${escapeXmlAttribute(staged.error)}"/>`;
    return {
      blocks: [{ type: "text", text: tag }],
      summaryText: tag,
    };
  }

  if (staged.rasterImage) {
    const openingTag = `<attachment n="${params.n}" kind="image"${originalNameAttr} mime="${escapeXmlAttribute(staged.mime)}" bytes="${staged.fileSize}" path="${escapeXmlAttribute(staged.finalPath)}">`;
    const bytes = await fs.readFile(staged.finalPath);
    const processor = params.imageProcessor ?? (await getDefaultNodeImageProcessor());
    const fitted = await fitImage(bytes, staged.mime, imageLimits(params.model), processor);

    const blocks: Array<TextContent | ImageContent> = [{ type: "text", text: openingTag }];
    const summaryParts: string[] = [openingTag];

    if (fitted.kind === "fitted") {
      blocks.push({
        type: "image",
        data: fitted.image.data,
        mimeType: fitted.image.mimeType,
      });
      if (fitted.notes.length > 0) {
        const joinedNotes = fitted.notes.join(" ");
        blocks.push({ type: "text", text: joinedNotes });
        summaryParts.push(joinedNotes);
      }
    } else {
      blocks.push({ type: "text", text: fitted.note });
      summaryParts.push(fitted.note);
    }

    blocks.push({ type: "text", text: "</attachment>" });
    summaryParts.push("</attachment>");

    return {
      blocks,
      summaryText: summaryParts.join("\n"),
    };
  }

  const fileTag = `<attachment n="${params.n}" kind="file"${originalNameAttr} mime="${escapeXmlAttribute(staged.mime)}" bytes="${staged.fileSize}" path="${escapeXmlAttribute(staged.finalPath)}"/>`;
  return {
    blocks: [{ type: "text", text: fileTag }],
    summaryText: fileTag,
  };
}

function isUpgradePlaceholderText(text: string): boolean {
  return FEISHU_CARD_UPGRADE_PLACEHOLDERS.has(text.trim());
}

function asObjectRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function extractInlineCardNode(node: unknown): string {
  const record = asObjectRecord(node);
  if (!record) {
    return "";
  }
  const tag = typeof record.tag === "string" ? record.tag.trim().toLowerCase() : "";
  if (tag === "a") {
    const text = typeof record.text === "string" ? record.text : "";
    const href = typeof record.href === "string" ? record.href.trim() : "";
    if (href && text && text.trim() !== href) {
      return `[${text}](${href})`;
    }
    return text || href;
  }
  if (tag === "at") {
    const name = typeof record.user_name === "string" ? record.user_name.trim() : "";
    return name ? `@${name}` : "";
  }
  if (typeof record.text === "string") {
    return record.text;
  }
  if (typeof record.content === "string") {
    return record.content;
  }
  return "";
}

function extractCardTableLines(node: Record<string, unknown>): string[] {
  const columnsRaw = Array.isArray(node.columns) ? node.columns : [];
  const rowsRaw = Array.isArray(node.rows) ? node.rows : [];
  const columns: Array<{ readonly key: string; readonly label: string }> = [];

  for (const colEntry of columnsRaw) {
    const col = asObjectRecord(colEntry);
    if (!col) {
      continue;
    }
    const key = typeof col.name === "string" ? col.name.trim() : "";
    if (!key) {
      continue;
    }
    const label =
      (typeof col.display_name === "string" && col.display_name.trim()) ||
      key;
    columns.push({ key, label });
  }

  if (columns.length === 0) {
    return [];
  }

  const lines: string[] = [];
  lines.push(`| ${columns.map((c) => c.label).join(" | ")} |`);
  lines.push(`| ${columns.map(() => "---").join(" | ")} |`);

  for (const rowEntry of rowsRaw) {
    const row = asObjectRecord(rowEntry);
    if (!row) {
      continue;
    }
    const cells = columns.map((col) => {
      const cellVal = row[col.key];
      if (cellVal === null || cellVal === undefined) {
        return "";
      }
      if (typeof cellVal === "string" || typeof cellVal === "number" || typeof cellVal === "boolean") {
        return String(cellVal).replace(/\r?\n/g, " ").trim();
      }
      const cellObj = asObjectRecord(cellVal);
      if (cellObj) {
        if (typeof cellObj.text === "string") {
          return cellObj.text.replace(/\r?\n/g, " ").trim();
        }
        if (typeof cellObj.content === "string") {
          return cellObj.content.replace(/\r?\n/g, " ").trim();
        }
      }
      return "";
    });
    lines.push(`| ${cells.join(" | ")} |`);
  }

  return lines;
}

/**
 * Pure JSON AST extractor for non-CardKit third-party Feishu `interactive` card payloads.
 * Traverses `header.title`, `elements`, `body.elements`, `i18n_elements`, and
 * `markdown`/`lark_md`/`plain_text`/`text`/`div`/`table` nodes with zero regexes,
 * filtering out Feishu's CardKit upgrade fallback placeholder.
 */
export function extractInteractiveCardText(rawCard: unknown): string {
  const collected: string[] = [];
  const pushText = (value: unknown): void => {
    if (typeof value !== "string") {
      return;
    }
    const filteredLines = value
      .replace(/\0/g, "")
      .split("\n")
      .filter((line) => !isUpgradePlaceholderText(line));
    const cleaned = filteredLines.join("\n").trim();
    if (!cleaned) {
      return;
    }
    collected.push(cleaned);
  };

  const visitElements = (elements: readonly unknown[], depth: number): void => {
    if (depth > 32) {
      return;
    }
    for (const element of elements) {
      if (Array.isArray(element)) {
        // Feishu `im.v1.message.get` often returns legacy card `elements` as 2D inline rows.
        const line = element.map(extractInlineCardNode).join("").replace(/\0/g, "").trim();
        if (line && !isUpgradePlaceholderText(line)) {
          collected.push(line);
        }
        continue;
      }
      visitNode(element, depth + 1);
    }
  };

  const visitNode = (node: unknown, depth: number): void => {
    if (depth > 32 || node === null || node === undefined) {
      return;
    }
    if (typeof node === "string") {
      pushText(node);
      return;
    }
    if (Array.isArray(node)) {
      visitElements(node, depth + 1);
      return;
    }
    const record = asObjectRecord(node);
    if (!record) {
      return;
    }

    const tag = typeof record.tag === "string" ? record.tag.trim().toLowerCase() : "";

    if (tag === "markdown" || tag === "lark_md" || tag === "plain_text") {
      pushText(typeof record.content === "string" ? record.content : record.text);
      return;
    }

    if (tag === "text") {
      pushText(typeof record.text === "string" ? record.text : record.content);
      return;
    }

    if (tag === "a") {
      pushText(extractInlineCardNode(record));
      return;
    }

    if (tag === "div") {
      if (record.text !== undefined) {
        visitNode(record.text, depth + 1);
      }
      if (Array.isArray(record.fields)) {
        for (const field of record.fields) {
          const fieldRecord = asObjectRecord(field);
          if (fieldRecord?.text !== undefined) {
            visitNode(fieldRecord.text, depth + 1);
          }
        }
      }
      return;
    }

    if (tag === "table") {
      for (const line of extractCardTableLines(record)) {
        pushText(line);
      }
      return;
    }

    if (tag === "note") {
      if (Array.isArray(record.elements)) {
        visitElements(record.elements, depth + 1);
      }
      return;
    }

    if (tag === "column_set") {
      if (Array.isArray(record.columns)) {
        visitElements(record.columns, depth + 1);
      }
      return;
    }

    if (
      tag === "column" ||
      tag === "collapsible_panel" ||
      tag === "interactive_container" ||
      tag === "form"
    ) {
      const header = asObjectRecord(record.header);
      if (header) {
        visitNode(header.title, depth + 1);
        visitNode(header.subtitle, depth + 1);
      }
      if (Array.isArray(record.elements)) {
        visitElements(record.elements, depth + 1);
      }
      return;
    }

    if (tag === "button" || tag === "img" || tag === "standard_icon" || tag === "hr") {
      return;
    }

    // Container-level card structures (`card`, `header`, `title`, `body`, `elements`, `i18n_elements`).
    if (record.card !== undefined) {
      visitNode(record.card, depth + 1);
    }

    const header = asObjectRecord(record.header);
    if (header) {
      visitNode(header.title, depth + 1);
      visitNode(header.subtitle, depth + 1);
    }

    if (record.title !== undefined && !header) {
      visitNode(record.title, depth + 1);
    }

    const body = asObjectRecord(record.body);
    if (body && Array.isArray(body.elements)) {
      visitElements(body.elements, depth + 1);
    }

    if (Array.isArray(record.elements)) {
      visitElements(record.elements, depth + 1);
    }

    const i18nElements = asObjectRecord(record.i18n_elements);
    if (i18nElements) {
      let chosenLocaleElements: readonly unknown[] | undefined;
      for (const locale of ["zh_cn", "en_us", "ja_jp"]) {
        const candidate = i18nElements[locale];
        if (Array.isArray(candidate) && candidate.length > 0) {
          chosenLocaleElements = candidate;
          break;
        }
      }
      if (!chosenLocaleElements) {
        for (const candidate of Object.values(i18nElements)) {
          if (Array.isArray(candidate) && candidate.length > 0) {
            chosenLocaleElements = candidate;
            break;
          }
        }
      }
      if (chosenLocaleElements) {
        visitElements(chosenLocaleElements, depth + 1);
      }
    }

    // Plain object carrying `{ content: "..." }` or `{ text: "..." }` without a `tag`.
    if (!tag && !header && !body && !Array.isArray(record.elements) && !i18nElements && record.card === undefined) {
      if (typeof record.content === "string") {
        pushText(record.content);
      } else if (typeof record.text === "string") {
        pushText(record.text);
      }
    }
  };

  visitNode(rawCard, 0);
  return collected.join("\n").trim();
}

interface ResolvedQuoteResult {
  readonly sender?: string;
  readonly blocks: Array<TextContent | ImageContent>;
  readonly textOnlyBody?: string;
  readonly plainTextSummary: string;
  readonly hasAttachments: boolean;
}

async function resolveExplicitQuote(
  params: AssembleSingleFeishuMessageBlocksParams,
): Promise<ResolvedQuoteResult | undefined> {
  const parentMessageId = params.parentMessageId?.trim();
  if (!parentMessageId || parentMessageId === params.messageId.trim()) {
    return undefined;
  }

  const effectiveIsExistingThread =
    params.isExistingThread ??
    Boolean(params.rootMessageId && params.rootMessageId.trim() !== params.messageId.trim());

  const isExplicitQuote =
    !effectiveIsExistingThread || parentMessageId !== params.rootMessageId?.trim();
  if (!isExplicitQuote) {
    return undefined;
  }

  // 1. Check persisted CardKit 2.0 bot-card Markdown index first.
  const botCardHit = await params.lookupBotCardSummary?.(parentMessageId);
  if (botCardHit && botCardHit.markdown.trim().length > 0) {
    const markdown = botCardHit.markdown.trim();
    const sender =
      sanitizeSenderDisplayName(botCardHit.senderName) ??
      sanitizeSenderDisplayName(params.botName);
    const senderAttr = sender ? ` sender="${escapeXmlAttribute(sender)}"` : "";
    const wrapped = `<quote${senderAttr}>\n${markdown}\n</quote>`;
    return {
      ...(sender ? { sender } : {}),
      blocks: [{ type: "text", text: wrapped }],
      textOnlyBody: markdown,
      plainTextSummary: wrapped,
      hasAttachments: false,
    };
  }

  // 2. Fallback to Feishu `im.v1.message.get`.
  const getMessage = resolveMessageGetFn(params.client);
  if (!getMessage) {
    return undefined;
  }

  let response: FeishuMessageGetResponse;
  try {
    response = await getMessage({
      path: { message_id: parentMessageId },
      params: { user_id_type: "open_id" },
    });
  } catch {
    return undefined;
  }

  if (response.code !== undefined && response.code !== 0) {
    return undefined;
  }
  const item = response.data?.items?.[0];
  if (!item || item.deleted === true) {
    return undefined;
  }

  const msgType = (item.msg_type ?? item.message_type ?? "").trim().toLowerCase();
  if (msgType === "audio") {
    return undefined;
  }

  const rawContent = item.body?.content ?? item.content ?? "";
  if (RECALLED_MESSAGE_MARKERS.has(rawContent.trim())) {
    return undefined;
  }

  // Resolve sender display name (never emitting raw `ou_...` or `om_...` IDs).
  const rawSenderId =
    item.sender?.id?.trim() ??
    item.sender?.sender_id?.open_id?.trim() ??
    "";
  let sender = sanitizeSenderDisplayName(item.sender?.sender_name);
  if (!sender) {
    if (
      item.sender?.sender_type === "app" ||
      (params.botOpenId && rawSenderId === params.botOpenId.trim())
    ) {
      sender = sanitizeSenderDisplayName(params.botName);
    } else if (rawSenderId) {
      sender = sanitizeSenderDisplayName(await params.resolveMemberName?.(rawSenderId));
    }
  }
  const senderAttr = sender ? ` sender="${escapeXmlAttribute(sender)}"` : "";

  if (msgType === "interactive") {
    let parsedCard: unknown;
    try {
      parsedCard = JSON.parse(rawContent);
    } catch {
      parsedCard = rawContent;
    }
    const cardText = extractInteractiveCardText(parsedCard);
    if (!cardText) {
      return undefined;
    }
    const wrapped = `<quote${senderAttr}>\n${cardText}\n</quote>`;
    return {
      ...(sender ? { sender } : {}),
      blocks: [{ type: "text", text: wrapped }],
      textOnlyBody: cardText,
      plainTextSummary: wrapped,
      hasAttachments: false,
    };
  }

  if (msgType !== "text" && msgType !== "post" && msgType !== "image" && msgType !== "file") {
    return undefined;
  }

  const quotedParsed = parseFeishuMessageContent(
    {
      messageType: msgType,
      content: rawContent,
      mentions: item.mentions,
    },
    params.botOpenId,
  );

  if (RECALLED_MESSAGE_MARKERS.has(quotedParsed.rawText.trim())) {
    return undefined;
  }

  if (quotedParsed.segments.length === 0) {
    return undefined;
  }

  // Pure text quote (no attachments).
  if (quotedParsed.attachments.length === 0) {
    const quotedText = quotedParsed.cleanText || quotedParsed.rawText;
    if (!quotedText.trim()) {
      return undefined;
    }
    const wrapped = `<quote${senderAttr}>\n${quotedText.trim()}\n</quote>`;
    return {
      ...(sender ? { sender } : {}),
      blocks: [{ type: "text", text: wrapped }],
      textOnlyBody: quotedText.trim(),
      plainTextSummary: wrapped,
      hasAttachments: false,
    };
  }

  // Quoted message with attachments: nest `<attachment n="..." ...>` blocks inside `<quote ...>...</quote>`.
  const innerBlocks: Array<TextContent | ImageContent> = [];
  const summaryParts: string[] = [`<quote${senderAttr}>`];

  for (const segment of quotedParsed.segments) {
    if (segment.kind === "text") {
      if (segment.text.trim().length > 0) {
        innerBlocks.push({ type: "text", text: segment.text });
        summaryParts.push(segment.text);
      }
      continue;
    }
    const n = params.counter.next;
    params.counter.next += 1;
    const built = await buildAttachmentBlocks({
      client: params.client,
      attachmentsDir: params.attachmentsDir,
      sourceMessageId: parentMessageId,
      attachment: segment,
      n,
      model: params.model,
      imageProcessor: params.imageProcessor,
    });
    innerBlocks.push(...built.blocks);
    summaryParts.push(built.summaryText);
  }

  if (innerBlocks.length === 0) {
    return undefined;
  }

  summaryParts.push("</quote>");
  return {
    ...(sender ? { sender } : {}),
    blocks: [
      { type: "text", text: `<quote${senderAttr}>` },
      ...innerBlocks,
      { type: "text", text: "</quote>" },
    ],
    plainTextSummary: summaryParts.join("\n"),
    hasAttachments: true,
  };
}

/**
 * Stages a single Feishu message's explicit `<quote>`, text segments, and attachments into
 * ordered `TextContent | ImageContent` blocks sharing a caller-owned sequential `counter` (`1..k`).
 * Designed for reuse by both live turns and offline `<missed_messages>` recovery.
 */
export async function assembleSingleFeishuMessageBlocks(
  params: AssembleSingleFeishuMessageBlocksParams,
): Promise<AssembledFeishuMessageBlocks> {
  const quote = await resolveExplicitQuote(params);

  const replyBlocks: Array<TextContent | ImageContent> = [];
  const replySummaryParts: string[] = [];
  let replyHasAttachments = false;

  for (const segment of params.parsed.segments) {
    if (segment.kind === "text") {
      if (segment.text.length > 0) {
        replyBlocks.push({ type: "text", text: segment.text });
        replySummaryParts.push(segment.text);
      }
      continue;
    }
    replyHasAttachments = true;
    const n = params.counter.next;
    params.counter.next += 1;
    const built = await buildAttachmentBlocks({
      client: params.client,
      attachmentsDir: params.attachmentsDir,
      sourceMessageId: params.messageId,
      attachment: segment,
      n,
      model: params.model,
      imageProcessor: params.imageProcessor,
    });
    replyBlocks.push(...built.blocks);
    replySummaryParts.push(built.summaryText);
  }

  const hasQuote = Boolean(quote);
  const hasAttachments = Boolean(quote?.hasAttachments) || replyHasAttachments;
  const hasMultimodalBlocks = hasQuote || hasAttachments;

  const blocks: Array<TextContent | ImageContent> = [];
  const summarySections: string[] = [];

  if (quote && !quote.hasAttachments && !replyHasAttachments) {
    // Text-only quote + text-only reply: produce a crisp single `<quote ...>\n...\n</quote>\n\n<reply>` block.
    const replyText = replySummaryParts.join("\n").trim();
    const combined = replyText
      ? `${quote.plainTextSummary}\n\n${replyText}`
      : quote.plainTextSummary;
    blocks.push({ type: "text", text: combined });
    summarySections.push(combined);
  } else {
    if (quote) {
      blocks.push(...quote.blocks);
      summarySections.push(quote.plainTextSummary);
    }
    if (replyBlocks.length > 0) {
      blocks.push(...replyBlocks);
      summarySections.push(replySummaryParts.join("\n"));
    }
  }

  return {
    blocks,
    plainTextSummary: summarySections.join("\n\n").trim(),
    hasMultimodalBlocks,
    hasQuote,
    hasAttachments,
  };
}

/**
 * Assembles a bound-group Feishu turn into a `pi-durable` `UserInput`:
 * - Returns plain `string` when the message contains only text (zero `<quote>` and zero `<attachment>`).
 * - Returns `Array<TextContent | ImageContent>` with `<quote>` and `<attachment n="1..k" ...>` blocks otherwise.
 */
export async function assembleBoundGroupMultimodalInput(
  params: AssembleBoundGroupMultimodalInputParams,
): Promise<AssembledMultimodalInput> {
  const counter: AttachmentSequenceCounter = { next: params.counterStart ?? 1 };
  const assembled = await assembleSingleFeishuMessageBlocks({
    ...params,
    counter,
  });

  if (!assembled.hasMultimodalBlocks) {
    const plainText = params.parsed.cleanText;
    return {
      content: plainText,
      plainTextSummary: plainText,
      hasMultimodalBlocks: false,
      nextCounter: counter.next,
    };
  }

  return {
    content: assembled.blocks,
    plainTextSummary: assembled.plainTextSummary,
    hasMultimodalBlocks: true,
    nextCounter: counter.next,
  };
}

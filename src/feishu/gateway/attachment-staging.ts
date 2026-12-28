import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Api, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import type { UserInput } from "@earendil-works/pi-durable";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { imageLimits, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import { getSharedNodeImageProcessor } from "../../agents/images.js";
import type { PendingThreadFileItem } from "../../storage/pending-thread-files.js";
import { createAndReplyCard } from "../cards/card-transport.js";
import {
  assertValidCardV2Schema,
  buildLinearContainer,
  escapeCardMarkdownText,
  formatMarkdownTextTag,
  updateCardKitWithSequenceRetry,
} from "../cards/schema-guard.js";
import type {
  CardKitV2Card,
  CardKitV2NonFormElement,
  CardKitV2TagColor,
  FeishuAttachmentSourceType,
  FeishuSdkClient,
  ParsedFeishuAttachmentRef,
} from "../types.js";
import {
  FEISHU_CARD_UPGRADE_PLACEHOLDER,
  extractInteractiveCardText,
  parseFeishuMessageContent,
  type ParsedFeishuMessageContent,
} from "./message-parser.js";

export { FEISHU_CARD_UPGRADE_PLACEHOLDER, extractInteractiveCardText };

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
  readonly contentSha256: string;
  readonly rasterImage?: DetectedRasterImage;
  readonly mime: string;
}

interface StagedAttachmentErrorResult {
  readonly ok: false;
  readonly error: string;
}

async function computeFileSha256(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  await pipeline(fsSync.createReadStream(filePath), hash);
  return hash.digest("hex");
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
    const [stat, header, contentSha256] = await Promise.all([
      fs.stat(existingPath),
      readLeadingBytes(existingPath, 32),
      computeFileSha256(existingPath),
    ]);
    const rasterImage = detectRasterImageMagic(header, stat.size);
    const mime = rasterImage
      ? rasterImage.mime
      : resolveFileExtAndMime(params.attachment.originalName, undefined, path.basename(existingPath)).mime;
    return {
      ok: true,
      finalPath: existingPath,
      fileSize: stat.size,
      contentSha256,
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
    const [stat, header, contentSha256] = await Promise.all([
      fs.stat(partPath),
      readLeadingBytes(partPath, 32),
      computeFileSha256(partPath),
    ]);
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
      contentSha256,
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
    const processor = params.imageProcessor ?? (await getSharedNodeImageProcessor());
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

function asObjectRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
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

export function formatQueuedFileByteSize(bytes: number): string {
  const safeBytes = Math.max(0, Math.floor(bytes));
  if (safeBytes < 1024) {
    return `${safeBytes} B`;
  }
  if (safeBytes < 1024 * 1024) {
    return `${(safeBytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  }
  return `${(safeBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

const MAX_VISIBLE_QUEUED_FILE_ROWS = 24;

export type QueuedFilesReceiptPhase = "waiting" | "attached";

function escapeProportionalFilenameForCardMarkdown(rawName: string): string {
  const singleLine = rawName.replace(/[\r\n\t]+/g, " ").trim() || "file";
  const htmlEscaped = escapeCardMarkdownText(singleLine);
  return htmlEscaped.replace(/([\\_*~`[\]])/g, "\\$1");
}

function resolveQueuedFileBadge(item: PendingThreadFileItem): {
  readonly label: string;
  readonly color: CardKitV2TagColor;
} {
  if (!item.ok) {
    return { label: "ERR", color: "red" };
  }
  const sourceName =
    item.originalName?.trim() ||
    (item.finalPath ? path.basename(item.finalPath) : "");
  const dotIdx = sourceName.lastIndexOf(".");
  const rawExt =
    dotIdx > 0 && dotIdx < sourceName.length - 1
      ? sourceName.slice(dotIdx + 1).toLowerCase().replace(/[^a-z0-9]/g, "")
      : "";

  if (rawExt === "pdf") {
    return { label: "PDF", color: "carmine" };
  }
  if (rawExt === "docx" || rawExt === "doc" || rawExt === "odt" || rawExt === "rtf") {
    return { label: rawExt.toUpperCase(), color: "blue" };
  }
  if (
    rawExt === "xlsx" ||
    rawExt === "xls" ||
    rawExt === "csv" ||
    rawExt === "tsv" ||
    rawExt === "ods"
  ) {
    return { label: rawExt.toUpperCase(), color: "green" };
  }
  if (rawExt === "pptx" || rawExt === "ppt" || rawExt === "odp" || rawExt === "key") {
    return { label: rawExt.toUpperCase(), color: "orange" };
  }
  if (
    item.isRasterImage ||
    rawExt === "png" ||
    rawExt === "jpg" ||
    rawExt === "jpeg" ||
    rawExt === "webp" ||
    rawExt === "gif" ||
    rawExt === "bmp" ||
    rawExt === "svg"
  ) {
    const imgLabel = rawExt === "jpeg" ? "JPG" : (rawExt.toUpperCase() || "IMG");
    return { label: imgLabel, color: "violet" };
  }
  if (
    rawExt === "zip" ||
    rawExt === "tar" ||
    rawExt === "gz" ||
    rawExt === "tgz" ||
    rawExt === "7z" ||
    rawExt === "rar"
  ) {
    return { label: rawExt.toUpperCase(), color: "indigo" };
  }
  if (rawExt === "md" || rawExt === "markdown" || rawExt === "txt" || rawExt === "log") {
    return { label: rawExt === "markdown" ? "MD" : rawExt.toUpperCase(), color: "neutral" };
  }
  if (
    rawExt === "json" ||
    rawExt === "jsonc" ||
    rawExt === "yaml" ||
    rawExt === "yml" ||
    rawExt === "toml" ||
    rawExt === "xml" ||
    rawExt === "sql" ||
    rawExt === "ts" ||
    rawExt === "tsx" ||
    rawExt === "js" ||
    rawExt === "mjs" ||
    rawExt === "cjs" ||
    rawExt === "py" ||
    rawExt === "go" ||
    rawExt === "rs" ||
    rawExt === "java" ||
    rawExt === "sh" ||
    rawExt === "html" ||
    rawExt === "css"
  ) {
    return { label: rawExt.toUpperCase(), color: "turquoise" };
  }

  const fallbackLabel =
    rawExt.length >= 2 && rawExt.length <= 5 ? rawExt.toUpperCase() : "FILE";
  return { label: fallbackLabel, color: "neutral" };
}

export function formatQueuedThreadFilesReceiptMarkdown(
  items: readonly PendingThreadFileItem[],
  phase: QueuedFilesReceiptPhase = "waiting",
): string {
  const lines = [
    phase === "attached" ? "Files received (attached):" : "Files received:",
  ];
  for (const item of items) {
    const displayName =
      item.originalName?.trim() ||
      (item.finalPath ? path.basename(item.finalPath) : "") ||
      item.resourceKey;
    const safeName = escapeCardMarkdownText(
      displayName.replace(/[\r\n\t]+/g, " ").replace(/`/g, "'").trim() || "file",
    );
    if (item.ok) {
      const sizeSuffix =
        typeof item.fileSize === "number" && Number.isFinite(item.fileSize)
          ? ` (${formatQueuedFileByteSize(item.fileSize)})`
          : "";
      lines.push(`- \`${safeName}\`${sizeSuffix}`);
    } else {
      const safeError = escapeCardMarkdownText(item.error || "unavailable");
      lines.push(`- \`${safeName}\` (download failed: ${safeError})`);
    }
  }
  if (phase === "waiting") {
    lines.push("");
    lines.push("You can keep sending files. Waiting for your text message before processing.");
  }
  return lines.join("\n");
}

export function formatQueuedThreadFilesReceiptText(
  items: readonly PendingThreadFileItem[],
  phase: QueuedFilesReceiptPhase = "waiting",
): string {
  const lines = ["Files received:"];
  for (const item of items) {
    const displayName =
      item.originalName?.trim() ||
      (item.finalPath ? path.basename(item.finalPath) : "") ||
      item.resourceKey;
    if (item.ok) {
      const sizeSuffix =
        typeof item.fileSize === "number" && Number.isFinite(item.fileSize)
          ? ` (${formatQueuedFileByteSize(item.fileSize)})`
          : "";
      lines.push(`- ${displayName}${sizeSuffix}`);
    } else {
      lines.push(`- ${displayName} (download failed: ${item.error || "unavailable"})`);
    }
  }
  if (phase === "waiting") {
    lines.push("");
    lines.push("You can keep sending files. Waiting for your text message before processing.");
  }
  return lines.join("\n");
}

export function buildQueuedThreadFilesReceiptCard(
  items: readonly PendingThreadFileItem[],
  phase: QueuedFilesReceiptPhase = "waiting",
): CardKitV2Card {
  let totalOkBytes = 0;
  let hasOkBytes = false;
  for (const item of items) {
    if (item.ok && typeof item.fileSize === "number" && Number.isFinite(item.fileSize)) {
      totalOkBytes += Math.max(0, item.fileSize);
      hasOkBytes = true;
    }
  }
  const countLabel = `${items.length}`;
  const aggregateMeta = hasOkBytes
    ? `${countLabel} · ${formatQueuedFileByteSize(totalOkBytes)}`
    : countLabel;

  const statusTag =
    phase === "attached"
      ? formatMarkdownTextTag("Attached", "neutral")
      : formatMarkdownTextTag("Waiting", "wathet");

  const visibleItems = items.slice(0, MAX_VISIBLE_QUEUED_FILE_ROWS);
  const rowElements: CardKitV2NonFormElement[] = visibleItems.map((item, idx) => {
    const displayName =
      item.originalName?.trim() ||
      (item.finalPath ? path.basename(item.finalPath) : "") ||
      item.resourceKey;
    const badge = resolveQueuedFileBadge(item);
    const safeFilename = escapeProportionalFilenameForCardMarkdown(displayName);
    const leftContent = `${formatMarkdownTextTag(badge.label, badge.color)} ${safeFilename}`;

    let rightContent = "";
    if (item.ok) {
      if (typeof item.fileSize === "number" && Number.isFinite(item.fileSize)) {
        rightContent = `<font color='grey'>${formatQueuedFileByteSize(item.fileSize)}</font>`;
      }
    } else {
      const shortReason = (item.error || "Failed").slice(0, 40);
      rightContent = `<font color='red'>${escapeCardMarkdownText(shortReason)}</font>`;
    }

    return {
      tag: "column_set",
      element_id: `qfr_r_${idx}`,
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "center",
          elements: [
            {
              tag: "markdown",
              element_id: `qfr_f_${idx}`,
              content: leftContent,
            },
          ],
        },
        ...(rightContent
          ? [
              {
                tag: "column" as const,
                width: "auto" as const,
                vertical_align: "center" as const,
                horizontal_align: "right" as const,
                elements: [
                  {
                    tag: "markdown" as const,
                    element_id: `qfr_s_${idx}`,
                    text_size: "notation" as const,
                    text_align: "right" as const,
                    content: rightContent,
                  },
                ],
              },
            ]
          : []),
      ],
    };
  });

  if (items.length > MAX_VISIBLE_QUEUED_FILE_ROWS) {
    const extraCount = items.length - MAX_VISIBLE_QUEUED_FILE_ROWS;
    rowElements.push({
      tag: "markdown",
      element_id: "qfr_more",
      text_size: "notation",
      content: `<font color='grey'>+${extraCount} more file${extraCount === 1 ? "" : "s"}</font>`,
    });
  }

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: {
        content:
          phase === "attached"
            ? `Files attached (${items.length})`
            : `Files received (${items.length})`,
      },
    },
    body: {
      vertical_spacing: "small",
      elements: [
        {
          tag: "column_set",
          element_id: "qfr_top",
          flex_mode: "none",
          horizontal_spacing: "small",
          columns: [
            {
              tag: "column",
              width: "weighted",
              weight: 1,
              vertical_align: "center",
              elements: [
                {
                  tag: "markdown",
                  element_id: "qfr_title",
                  content: `**Files Received**  <font color='grey'>${aggregateMeta}</font>`,
                },
              ],
            },
            {
              tag: "column",
              width: "auto",
              vertical_align: "center",
              horizontal_align: "right",
              elements: [
                {
                  tag: "markdown",
                  element_id: "qfr_state",
                  text_align: "right",
                  content: statusTag,
                },
              ],
            },
          ],
        },
        buildLinearContainer({
          elementId: "qfr_box",
          borderColor: "grey",
          cornerRadius: "8px",
          padding: "8px 12px",
          verticalSpacing: "small",
          elements: rowElements,
        }),
        ...(phase === "waiting"
          ? [
              {
                tag: "markdown" as const,
                element_id: "qfr_hint",
                text_size: "notation" as const,
                content:
                  "<font color='grey'>You can keep sending files. Waiting for your text message before processing.</font>",
              },
            ]
          : []),
      ],
    },
  };
  assertValidCardV2Schema(card);
  return card;
}

export async function stageStandaloneThreadFileItems(params: {
  readonly client?: FeishuSdkClient;
  readonly attachmentsDir: string;
  readonly sourceMessageId: string;
  readonly attachments: readonly ParsedFeishuAttachmentRef[];
  readonly queuedAt?: string;
}): Promise<PendingThreadFileItem[]> {
  const queuedAt = params.queuedAt ?? new Date().toISOString();
  const stagedItems: PendingThreadFileItem[] = [];
  for (const attachment of params.attachments) {
    const staged = await stageAttachmentToDisk({
      client: params.client,
      attachmentsDir: params.attachmentsDir,
      sourceMessageId: params.sourceMessageId,
      attachment,
    });
    if (staged.ok) {
      stagedItems.push({
        sourceMessageId: params.sourceMessageId,
        resourceKey: attachment.resourceKey,
        ...(attachment.originalName ? { originalName: attachment.originalName } : {}),
        ok: true,
        finalPath: staged.finalPath,
        fileSize: staged.fileSize,
        contentSha256: staged.contentSha256,
        mime: staged.mime,
        ...(staged.rasterImage ? { isRasterImage: true } : {}),
        queuedAt,
      });
    } else {
      stagedItems.push({
        sourceMessageId: params.sourceMessageId,
        resourceKey: attachment.resourceKey,
        ...(attachment.originalName ? { originalName: attachment.originalName } : {}),
        ok: false,
        error: staged.error,
        queuedAt,
      });
    }
  }
  return stagedItems;
}

function normalizeDedupOriginalName(item: PendingThreadFileItem): string {
  return (item.originalName ?? "").trim();
}

export async function mergePendingThreadFileItems(
  existing: readonly PendingThreadFileItem[],
  incoming: readonly PendingThreadFileItem[],
): Promise<PendingThreadFileItem[]> {
  const merged: PendingThreadFileItem[] = [];
  const seenMessageResourceKeys = new Set<string>();
  const seenNameAndHash = new Map<string, PendingThreadFileItem>();

  for (const rawItem of [...existing, ...incoming]) {
    const msgResKey = `${rawItem.sourceMessageId}::${rawItem.resourceKey}`;
    if (seenMessageResourceKeys.has(msgResKey)) {
      continue;
    }

    let item = rawItem;
    if (item.ok && item.finalPath && !item.contentSha256) {
      try {
        const sha = await computeFileSha256(item.finalPath);
        item = { ...item, contentSha256: sha };
      } catch {
        // File missing or unreadable; materializeQueuedThreadFileBlocks will surface cleanly.
      }
    }

    if (item.ok && item.contentSha256) {
      const nameHashKey = `${normalizeDedupOriginalName(item)}\0${item.contentSha256}`;
      const alreadyQueued = seenNameAndHash.get(nameHashKey);
      if (alreadyQueued) {
        seenMessageResourceKeys.add(msgResKey);
        if (item.finalPath && item.finalPath !== alreadyQueued.finalPath) {
          await fs.unlink(item.finalPath).catch(() => {});
        }
        continue;
      }
      seenNameAndHash.set(nameHashKey, item);
    }

    seenMessageResourceKeys.add(msgResKey);
    merged.push(item);
  }

  return merged;
}

export async function materializeQueuedThreadFileBlocks(params: {
  readonly items: readonly PendingThreadFileItem[];
  readonly counter: AttachmentSequenceCounter;
  readonly model?: Model<Api>;
  readonly imageProcessor?: ImageProcessor;
}): Promise<{
  readonly blocks: Array<TextContent | ImageContent>;
  readonly plainTextSummary: string;
}> {
  const blocks: Array<TextContent | ImageContent> = [];
  const summaryParts: string[] = [];

  for (const item of params.items) {
    const n = params.counter.next;
    params.counter.next += 1;
    const originalNameAttr = item.originalName
      ? ` original_name="${escapeXmlAttribute(item.originalName)}"`
      : "";

    if (!item.ok || !item.finalPath) {
      const errReason = item.error || "download failed";
      const tag = `<attachment n="${n}" kind="file"${originalNameAttr} error="${escapeXmlAttribute(errReason)}"/>`;
      blocks.push({ type: "text", text: tag });
      summaryParts.push(tag);
      continue;
    }

    let statSize = item.fileSize;
    try {
      const stat = await fs.stat(item.finalPath);
      statSize = stat.size;
    } catch {
      const tag = `<attachment n="${n}" kind="file"${originalNameAttr} error="staged file missing on disk"/>`;
      blocks.push({ type: "text", text: tag });
      summaryParts.push(tag);
      continue;
    }

    const mime =
      item.mime ||
      resolveFileExtAndMime(item.originalName, undefined, path.basename(item.finalPath)).mime;
    const fileSize = statSize ?? 0;

    if (item.isRasterImage) {
      const openingTag = `<attachment n="${n}" kind="image"${originalNameAttr} mime="${escapeXmlAttribute(mime)}" bytes="${fileSize}" path="${escapeXmlAttribute(item.finalPath)}">`;
      const bytes = await fs.readFile(item.finalPath);
      const processor = params.imageProcessor ?? (await getSharedNodeImageProcessor());
      const fitted = await fitImage(bytes, mime, imageLimits(params.model), processor);

      blocks.push({ type: "text", text: openingTag });
      const itemSummary: string[] = [openingTag];
      if (fitted.kind === "fitted") {
        blocks.push({
          type: "image",
          data: fitted.image.data,
          mimeType: fitted.image.mimeType,
        });
        if (fitted.notes.length > 0) {
          const joinedNotes = fitted.notes.join(" ");
          blocks.push({ type: "text", text: joinedNotes });
          itemSummary.push(joinedNotes);
        }
      } else {
        blocks.push({ type: "text", text: fitted.note });
        itemSummary.push(fitted.note);
      }
      blocks.push({ type: "text", text: "</attachment>" });
      itemSummary.push("</attachment>");
      summaryParts.push(itemSummary.join("\n"));
      continue;
    }

    const fileTag = `<attachment n="${n}" kind="file"${originalNameAttr} mime="${escapeXmlAttribute(mime)}" bytes="${fileSize}" path="${escapeXmlAttribute(item.finalPath)}"/>`;
    blocks.push({ type: "text", text: fileTag });
    summaryParts.push(fileTag);
  }

  return {
    blocks,
    plainTextSummary: summaryParts.join("\n"),
  };
}

type FeishuMessageReplyFn = (req: {
  readonly path: { readonly message_id: string };
  readonly data: {
    readonly msg_type: string;
    readonly reply_in_thread?: boolean;
    readonly content: string;
  };
}) => Promise<{
  readonly code?: number;
  readonly msg?: string;
  readonly data?: { readonly message_id?: string };
}>;

type FeishuMessageUpdateFn = (req: {
  readonly path: { readonly message_id: string };
  readonly data: {
    readonly msg_type: string;
    readonly content: string;
  };
}) => Promise<{
  readonly code?: number;
  readonly msg?: string;
}>;

function resolveImMessageReplyFn(client?: FeishuSdkClient): FeishuMessageReplyFn | undefined {
  const imAny = (client as { im?: Record<string, unknown> } | undefined)?.im;
  const v1Msg = (imAny?.v1 as { message?: { reply?: FeishuMessageReplyFn } } | undefined)?.message;
  if (typeof v1Msg?.reply === "function") {
    return v1Msg.reply.bind(v1Msg);
  }
  const directMsg = (imAny as { message?: { reply?: FeishuMessageReplyFn } } | undefined)?.message;
  if (typeof directMsg?.reply === "function") {
    return directMsg.reply.bind(directMsg);
  }
  return undefined;
}

function resolveImMessageUpdateFn(client?: FeishuSdkClient): FeishuMessageUpdateFn | undefined {
  const imAny = (client as { im?: Record<string, unknown> } | undefined)?.im;
  const v1Msg = (imAny?.v1 as { message?: { update?: FeishuMessageUpdateFn } } | undefined)?.message;
  if (typeof v1Msg?.update === "function") {
    return v1Msg.update.bind(v1Msg);
  }
  const directMsg = (imAny as { message?: { update?: FeishuMessageUpdateFn } } | undefined)?.message;
  if (typeof directMsg?.update === "function") {
    return directMsg.update.bind(directMsg);
  }
  return undefined;
}

function hasCardKitTransport(client?: FeishuSdkClient): client is FeishuSdkClient {
  const cardApi = (
    client as { cardkit?: { v1?: { card?: { create?: unknown; update?: unknown } } } } | undefined
  )?.cardkit?.v1?.card;
  return (
    typeof cardApi?.create === "function" &&
    typeof cardApi?.update === "function" &&
    Boolean(resolveImMessageReplyFn(client))
  );
}

export async function sendOrUpdateQueuedFilesReceipt(params: {
  readonly client?: FeishuSdkClient;
  readonly replyAnchorMessageId: string;
  readonly existingReceiptMessageId?: string;
  readonly existingReceiptCardId?: string;
  readonly existingReceiptSequence?: number;
  readonly items: readonly PendingThreadFileItem[];
}): Promise<{
  readonly receiptMessageId?: string;
  readonly receiptCardId?: string;
  readonly receiptSequence?: number;
  readonly markdown: string;
  readonly updated: boolean;
}> {
  const markdown = formatQueuedThreadFilesReceiptMarkdown(params.items);
  const plainText = formatQueuedThreadFilesReceiptText(params.items);
  const existingMsgId = params.existingReceiptMessageId?.trim();
  const existingCardId = params.existingReceiptCardId?.trim();

  if (hasCardKitTransport(params.client)) {
    const card = buildQueuedThreadFilesReceiptCard(params.items, "waiting");
    if (existingCardId) {
      let seq = Math.max(1, params.existingReceiptSequence ?? 1);
      try {
        const updated = await updateCardKitWithSequenceRetry({
          client: params.client,
          cardId: existingCardId,
          card,
          getSequence: () => seq,
          setSequence: (next) => {
            seq = next;
          },
          uuidPrefix: "qfiles",
        });
        return {
          ...(existingMsgId ? { receiptMessageId: existingMsgId } : {}),
          receiptCardId: existingCardId,
          receiptSequence: updated.sequence,
          markdown,
          updated: true,
        };
      } catch {
        // Fall back to creating a fresh CardKit receipt below if the previous card was deleted/expired.
      }
    }

    try {
      const created = await createAndReplyCard({
        client: params.client,
        replyToMessageId: params.replyAnchorMessageId,
        card,
        replyInThread: true,
        cardLabel: "queued files receipt card",
      });
      return {
        ...(created.messageId ? { receiptMessageId: created.messageId } : {}),
        receiptCardId: created.cardId,
        receiptSequence: 1,
        markdown,
        updated: false,
      };
    } catch {
      // Fall back to plain-text transport if CardKit creation failed unexpectedly.
    }
  }

  const content = JSON.stringify({ text: plainText });
  const updateFn = resolveImMessageUpdateFn(params.client);
  if (existingMsgId && !existingCardId && updateFn) {
    try {
      const updateRes = await updateFn({
        path: { message_id: existingMsgId },
        data: {
          msg_type: "text",
          content,
        },
      });
      if (updateRes?.code === undefined || updateRes.code === 0) {
        return { receiptMessageId: existingMsgId, markdown, updated: true };
      }
    } catch {
      // Fall back to posting a fresh reply below if in-place edit failed.
    }
  }

  const replyFn = resolveImMessageReplyFn(params.client);
  if (!replyFn) {
    return {
      ...(existingMsgId ? { receiptMessageId: existingMsgId } : {}),
      ...(existingCardId ? { receiptCardId: existingCardId } : {}),
      markdown,
      updated: false,
    };
  }

  try {
    const replyRes = await replyFn({
      path: { message_id: params.replyAnchorMessageId },
      data: {
        msg_type: "text",
        reply_in_thread: true,
        content,
      },
    });
    if (replyRes?.code === undefined || replyRes.code === 0) {
      const newId = replyRes?.data?.message_id?.trim();
      return {
        ...(newId ? { receiptMessageId: newId } : {}),
        markdown,
        updated: false,
      };
    }
  } catch {
    // Non-fatal: queued files remain safely persisted on disk even if receipt delivery failed.
  }

  return {
    ...(existingMsgId ? { receiptMessageId: existingMsgId } : {}),
    ...(existingCardId ? { receiptCardId: existingCardId } : {}),
    markdown,
    updated: false,
  };
}

export async function sealQueuedFilesReceipt(params: {
  readonly client?: FeishuSdkClient;
  readonly receiptCardId?: string;
  readonly receiptSequence?: number;
  readonly items: readonly PendingThreadFileItem[];
}): Promise<{ readonly sealed: boolean; readonly markdown: string }> {
  const markdown = formatQueuedThreadFilesReceiptMarkdown(params.items, "attached");
  const cardId = params.receiptCardId?.trim();
  if (!cardId || !hasCardKitTransport(params.client) || params.items.length === 0) {
    return { sealed: false, markdown };
  }

  let seq = Math.max(1, params.receiptSequence ?? 1);
  try {
    const card = buildQueuedThreadFilesReceiptCard(params.items, "attached");
    await updateCardKitWithSequenceRetry({
      client: params.client,
      cardId,
      card,
      getSequence: () => seq,
      setSequence: (next) => {
        seq = next;
      },
      uuidPrefix: "qseal",
    });
    return { sealed: true, markdown };
  } catch {
    return { sealed: false, markdown };
  }
}

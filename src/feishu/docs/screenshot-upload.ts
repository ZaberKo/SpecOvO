import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { FeishuSdkClient } from "../types.js";
import type { PendingDocxImageUpload } from "./review-schema.js";

const ALLOWED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
export const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024; // 10 MiB

function detectImageFormatFromMagicBytes(
  buf: Buffer,
): ".png" | ".jpg" | ".gif" | ".webp" | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return ".png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return ".jpg";
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return ".gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return ".webp";
  }
  return null;
}

function extensionMatchesFormat(
  ext: string,
  detected: ".png" | ".jpg" | ".gif" | ".webp",
): boolean {
  if (detected === ".jpg") {
    return ext === ".jpg" || ext === ".jpeg";
  }
  return ext === detected;
}

/**
 * Validate and load a local test-generated screenshot within `allowedRootDir`.
 * Enforces path-traversal protection (`resolved.startsWith(sandboxRoot + path.sep)`),
 * extension allowlisting, size bounds, magic-byte inspection, and randomized upload filenames.
 */
export async function readValidatedScreenshotUpload(params: {
  filePath: string;
  allowedRootDir?: string;
  allowedRootDirs?: readonly string[];
  maxBytes?: number;
}): Promise<{ uploadFileName: string; buffer: Buffer }> {
  const maxBytes = params.maxBytes ?? MAX_SCREENSHOT_BYTES;
  if (!params.filePath || params.filePath.includes("\0")) {
    throw new Error("Invalid screenshot file path");
  }

  const candidateRoots = [
    ...(params.allowedRootDirs ?? []),
    ...(params.allowedRootDir ? [params.allowedRootDir] : []),
  ].filter((dir) => dir.trim().length > 0);
  if (candidateRoots.length === 0) {
    throw new Error("At least one allowedRootDir is required to validate screenshot uploads");
  }

  let realCandidate: string | null = null;
  for (const root of candidateRoots) {
    let realRoot: string;
    try {
      realRoot = await fs.realpath(path.resolve(root));
    } catch {
      continue;
    }
    const candidateResolved = path.isAbsolute(params.filePath)
      ? path.resolve(params.filePath)
      : path.resolve(realRoot, params.filePath);
    const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
    if (!candidateResolved.startsWith(rootPrefix)) {
      continue;
    }
    let resolvedReal: string;
    try {
      resolvedReal = await fs.realpath(candidateResolved);
    } catch {
      continue;
    }
    if (!resolvedReal.startsWith(rootPrefix)) {
      throw new Error(
        `Screenshot symlink "${params.filePath}" escapes allowed sandbox directory`,
      );
    }
    realCandidate = resolvedReal;
    break;
  }

  if (!realCandidate) {
    throw new Error(
      `Screenshot path "${params.filePath}" escapes allowed sandbox directory`,
    );
  }

  const ext = path.extname(path.basename(realCandidate)).toLowerCase();
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
    throw new Error(
      `Unsupported screenshot extension "${ext}"; allowed: .png, .jpg, .jpeg, .gif, .webp`,
    );
  }

  const stat = await fs.stat(realCandidate);
  if (!stat.isFile()) {
    throw new Error(`Screenshot path "${params.filePath}" is not a regular file`);
  }
  if (stat.size <= 0 || stat.size > maxBytes) {
    throw new Error(
      `Screenshot "${path.basename(realCandidate)}" size (${stat.size} bytes) is out of bounds (1..${maxBytes})`,
    );
  }

  const buffer = await fs.readFile(realCandidate);
  const detected = detectImageFormatFromMagicBytes(buffer);
  if (!detected || !extensionMatchesFormat(ext, detected)) {
    throw new Error(
      `Screenshot "${path.basename(realCandidate)}" content magic bytes do not match extension "${ext}"`,
    );
  }

  const uploadFileName = `screenshot-${randomUUID()}${detected}`;
  return {
    uploadFileName,
    buffer,
  };
}

/**
 * Validates, uploads, and attaches all pending Gate-2 test screenshots onto their
 * placeholder `Image` blocks inside a newly populated review Cloud Doc.
 */
export async function uploadAndAttachDocxScreenshots(params: {
  readonly client: FeishuSdkClient;
  readonly documentId: string;
  readonly pendingUploads: readonly PendingDocxImageUpload[];
  readonly blockIdMap: ReadonlyMap<string, string>;
  readonly screenshotAllowedRootDir?: string;
  readonly screenshotAllowedRootDirs?: readonly string[];
}): Promise<void> {
  if (params.pendingUploads.length === 0) {
    return;
  }

  const allowedRoots = [
    ...(params.screenshotAllowedRootDirs ?? []),
    ...(params.screenshotAllowedRootDir ? [params.screenshotAllowedRootDir] : []),
  ];
  if (allowedRoots.length === 0) {
    throw new Error(
      "screenshotAllowedRootDir is required when publishing review docs with screenshots",
    );
  }

  for (const pending of params.pendingUploads) {
    const targetBlockId =
      params.blockIdMap.get(pending.placeholderBlockId) ?? pending.placeholderBlockId;
    const validated = await readValidatedScreenshotUpload({
      filePath: pending.screenshot.filePath,
      allowedRootDirs: allowedRoots,
    });

    const uploadRes = await params.client.drive.media.uploadAll({
      data: {
        file_name: validated.uploadFileName,
        parent_type: "docx_image",
        parent_node: targetBlockId,
        size: validated.buffer.length,
        file: validated.buffer,
        extra: JSON.stringify({ drive_route_token: params.documentId }),
      },
    });
    const fileToken = uploadRes?.file_token;
    if (!fileToken) {
      throw new Error(
        `Failed to upload Gate-2 screenshot "${pending.screenshot.filePath}": no file_token returned`,
      );
    }

    const patchRes = await params.client.docx.documentBlock.patch({
      path: {
        document_id: params.documentId,
        block_id: targetBlockId,
      },
      data: {
        replace_image: {
          token: fileToken,
        },
      },
    });
    if (patchRes.code !== undefined && patchRes.code !== 0) {
      throw new Error(
        `Failed to attach screenshot to block "${targetBlockId}": ${patchRes.msg ?? String(patchRes.code)}`,
      );
    }
  }
}

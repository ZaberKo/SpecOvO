import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { FeishuSdkClient } from "../types.js";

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

  const uploadFileName = `screenshot-${Date.now()}${detected}`;
  return {
    uploadFileName,
    buffer,
  };
}

export function hasFeishuMessageImageUploadApi(client: FeishuSdkClient): boolean {
  const imImageApi = client.im as unknown as
    | {
        v1?: { image?: { create?: unknown } };
        image?: { create?: unknown };
      }
    | undefined;
  const createFn = imImageApi?.v1?.image?.create ?? imImageApi?.image?.create;
  return typeof createFn === "function";
}

/**
 * Shared Feishu `im.v1.image.create` (`image_type: "message"`) buffer uploader used by
 * CardKit 2.0 inline screenshots and animated waiting-bar spinner GIF uploads.
 */
export async function uploadFeishuMessageImageBuffer(params: {
  readonly client: FeishuSdkClient;
  readonly buffer: Buffer;
  readonly label: string;
}): Promise<string> {
  const imImageApi = params.client.im as unknown as
    | {
        v1?: {
          image?: {
            create?: (payload: {
              data: { image_type: "message"; image: Buffer };
            }) => Promise<{
              code?: number;
              msg?: string;
              data?: { image_key?: string };
              image_key?: string;
            }>;
          };
        };
        image?: {
          create?: (payload: {
            data: { image_type: "message"; image: Buffer };
          }) => Promise<{
            code?: number;
            msg?: string;
            data?: { image_key?: string };
            image_key?: string;
          }>;
        };
      }
    | undefined;

  const createFn = imImageApi?.v1?.image?.create ?? imImageApi?.image?.create;
  if (typeof createFn !== "function") {
    throw new Error(
      `Feishu SDK client lacks im.v1.image.create for uploading "${params.label}"`,
    );
  }

  const res = await createFn({
    data: {
      image_type: "message",
      image: params.buffer,
    },
  });
  if (res && res.code !== undefined && res.code !== 0) {
    throw new Error(
      `Failed to upload Feishu image "${params.label}": ${res.msg ?? String(res.code)}`,
    );
  }
  const imageKey = res?.data?.image_key?.trim() || res?.image_key?.trim();
  if (!imageKey) {
    throw new Error(
      `Failed to upload Feishu image "${params.label}": no image_key returned`,
    );
  }
  return imageKey;
}

/**
 * Uploads a validated local raster screenshot for inline rendering inside a CardKit 2.0
 * `{ tag: "img", img_key }` element via Feishu `im.v1.image.create` (`image_type: "message"`).
 */
export async function uploadCardMessageScreenshot(params: {
  readonly client: FeishuSdkClient;
  readonly filePath: string;
  readonly allowedRootDirs: readonly string[];
}): Promise<string> {
  const validated = await readValidatedScreenshotUpload({
    filePath: params.filePath,
    allowedRootDirs: params.allowedRootDirs,
  });

  return uploadFeishuMessageImageBuffer({
    client: params.client,
    buffer: validated.buffer,
    label: path.basename(params.filePath),
  });
}

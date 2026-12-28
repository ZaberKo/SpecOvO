import type { FeishuSdkClient } from "../../types.js";

const SPINNER_SIZE = 48;
const SPINNER_FRAME_COUNT = 8;
const SPINNER_DELAY_CENTISECONDS = 9; // 90ms/frame (~720ms/rev)
const SPINNER_RING_RADIUS = 15.5;
const SPINNER_DOT_RADIUS = 3.9;

/**
 * 16-entry Global Color Table (RGB triples):
 * - Index 0: Transparent background
 * - Indices 1..8: Clockwise indigo-to-slate gradient visible on both pure-white
 *   Light Mode (`#FFFFFF`) and Feishu Dark Mode (`#1F2329`) with zero matte halo.
 */
const SPINNER_PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [0, 0, 0], // 0: transparent
  [99, 102, 241], // 1: #6366F1 (active head)
  [114, 117, 243], // 2: #7275F3
  [129, 140, 248], // 3: #818CF8
  [142, 152, 232], // 4: #8E98E8
  [148, 163, 184], // 5: #94A3B8
  [134, 148, 168], // 6: #8694A8
  [122, 135, 155], // 7: #7A879B
  [112, 124, 143], // 8: #707C8F (tail)
  [0, 0, 0],
  [0, 0, 0],
  [0, 0, 0],
  [0, 0, 0],
  [0, 0, 0],
  [0, 0, 0],
  [0, 0, 0],
];

function lzwEncodeGifPixels(pixels: Uint8Array, minCodeSize = 4): Uint8Array {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;

  const outBytes: number[] = [];
  let bitBuffer = 0;
  let bitCount = 0;
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;

  const emitCode = (code: number): void => {
    bitBuffer |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      outBytes.push(bitBuffer & 0xff);
      bitBuffer >>>= 8;
      bitCount -= 8;
    }
  };

  let dict = new Map<number, number>();
  const resetDict = (): void => {
    dict = new Map<number, number>();
    codeSize = minCodeSize + 1;
    nextCode = eoiCode + 1;
  };

  emitCode(clearCode);
  if (pixels.length === 0) {
    emitCode(eoiCode);
    if (bitCount > 0) {
      outBytes.push(bitBuffer & 0xff);
    }
    return Uint8Array.from(outBytes);
  }

  let prefix = pixels[0]!;
  for (let i = 1; i < pixels.length; i += 1) {
    const k = pixels[i]!;
    const key = (prefix << 8) | k;
    const matched = dict.get(key);
    if (matched !== undefined) {
      prefix = matched;
      continue;
    }

    emitCode(prefix);
    if (nextCode < 4096) {
      dict.set(key, nextCode);
      nextCode += 1;
      if (nextCode > (1 << codeSize) && codeSize < 12) {
        codeSize += 1;
      }
    } else {
      emitCode(clearCode);
      resetDict();
    }
    prefix = k;
  }

  emitCode(prefix);
  emitCode(eoiCode);
  if (bitCount > 0) {
    outBytes.push(bitBuffer & 0xff);
  }
  return Uint8Array.from(outBytes);
}

function renderSpinnerFramePixels(activeStep: number): Uint8Array {
  const pixels = new Uint8Array(SPINNER_SIZE * SPINNER_SIZE);
  const center = (SPINNER_SIZE - 1) / 2;
  const rSq = SPINNER_DOT_RADIUS * SPINNER_DOT_RADIUS;

  const dots: Array<{ readonly cx: number; readonly cy: number; readonly colorIndex: number }> = [];
  for (let d = 0; d < SPINNER_FRAME_COUNT; d += 1) {
    const angle = -Math.PI / 2 + (d * 2 * Math.PI) / SPINNER_FRAME_COUNT;
    const cx = center + SPINNER_RING_RADIUS * Math.cos(angle);
    const cy = center + SPINNER_RING_RADIUS * Math.sin(angle);
    // Distance behind `activeStep` in clockwise direction (0 = brightest head, 7 = dimmest tail)
    const trailDist = (activeStep - d + SPINNER_FRAME_COUNT) % SPINNER_FRAME_COUNT;
    const colorIndex = 1 + trailDist;
    dots.push({ cx, cy, colorIndex });
  }

  for (let y = 0; y < SPINNER_SIZE; y += 1) {
    for (let x = 0; x < SPINNER_SIZE; x += 1) {
      for (let d = 0; d < dots.length; d += 1) {
        const dot = dots[d]!;
        const dx = x - dot.cx;
        const dy = y - dot.cy;
        if (dx * dx + dy * dy <= rSq) {
          pixels[y * SPINNER_SIZE + x] = dot.colorIndex;
          break;
        }
      }
    }
  }

  return pixels;
}

function buildSpinnerGifBuffer(): Buffer {
  const chunks: number[] = [];
  const pushAscii = (str: string): void => {
    for (let i = 0; i < str.length; i += 1) {
      chunks.push(str.charCodeAt(i) & 0xff);
    }
  };
  const pushU16LE = (val: number): void => {
    chunks.push(val & 0xff, (val >>> 8) & 0xff);
  };

  // 1. Header (`GIF89a`)
  pushAscii("GIF89a");

  // 2. Logical Screen Descriptor (16-color Global Color Table: 0x80 | 0x70 | 0x03 = 0xF3)
  pushU16LE(SPINNER_SIZE);
  pushU16LE(SPINNER_SIZE);
  chunks.push(0xf3, 0x00, 0x00);

  // 3. Global Color Table (16 * 3 = 48 bytes)
  for (let i = 0; i < 16; i += 1) {
    const rgb = SPINNER_PALETTE[i] ?? [0, 0, 0];
    chunks.push(rgb[0], rgb[1], rgb[2]);
  }

  // 4. Netscape 2.0 Infinite Loop Application Extension
  chunks.push(0x21, 0xff, 0x0b);
  pushAscii("NETSCAPE2.0");
  chunks.push(0x03, 0x01, 0x00, 0x00, 0x00);

  // 5. Animated Frames
  const minCodeSize = 4;
  for (let frame = 0; frame < SPINNER_FRAME_COUNT; frame += 1) {
    // Graphic Control Extension: disposal=2 (restore to background), transparent=1 -> (2 << 2) | 1 = 0x09
    chunks.push(0x21, 0xf9, 0x04, 0x09);
    pushU16LE(SPINNER_DELAY_CENTISECONDS);
    chunks.push(0x00, 0x00);

    // Image Descriptor
    chunks.push(0x2c);
    pushU16LE(0);
    pushU16LE(0);
    pushU16LE(SPINNER_SIZE);
    pushU16LE(SPINNER_SIZE);
    chunks.push(0x00);

    // LZW Image Data
    chunks.push(minCodeSize);
    const compressed = lzwEncodeGifPixels(renderSpinnerFramePixels(frame), minCodeSize);
    for (let offset = 0; offset < compressed.length; offset += 255) {
      const sub = compressed.subarray(offset, Math.min(compressed.length, offset + 255));
      chunks.push(sub.length);
      for (let j = 0; j < sub.length; j += 1) {
        chunks.push(sub[j]!);
      }
    }
    chunks.push(0x00);
  }

  // 6. GIF Trailer
  chunks.push(0x3b);
  return Buffer.from(chunks);
}

let cachedSpinnerGifBuffer: Buffer | null = null;

/**
 * Returns the deterministic 8-frame `48x48` transparent circular animated GIF89a
 * buffer (rendered at `16px 16px` inside CardKit 2.0 waiting bars).
 */
export function getSpinnerGifBuffer(): Buffer {
  if (!cachedSpinnerGifBuffer) {
    cachedSpinnerGifBuffer = buildSpinnerGifBuffer();
  }
  return cachedSpinnerGifBuffer;
}

const resolvedSpinnerKeyByClient = new WeakMap<FeishuSdkClient, string>();
const inflightSpinnerUploadByClient = new WeakMap<
  FeishuSdkClient,
  Promise<string | undefined>
>();

/**
 * Lazily uploads the animated transparent spinner GIF once per `FeishuSdkClient`
 * via `im.v1.image.create` (`image_type: "message"`) and caches the resulting `img_key`.
 * Degrades cleanly to `undefined` when `im.v1.image.create` is absent (offline mocks) or fails.
 */
export async function ensureSpinnerImageKey(
  client: FeishuSdkClient,
): Promise<string | undefined> {
  const cached = resolvedSpinnerKeyByClient.get(client);
  if (cached) {
    return cached;
  }
  const inflight = inflightSpinnerUploadByClient.get(client);
  if (inflight) {
    return inflight;
  }

  const imImageApi = client.im as unknown as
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
    return undefined;
  }

  const uploadPromise = (async (): Promise<string | undefined> => {
    try {
      const res = await createFn({
        data: {
          image_type: "message",
          image: getSpinnerGifBuffer(),
        },
      });
      if (res && res.code !== undefined && res.code !== 0) {
        return undefined;
      }
      const imageKey = res?.data?.image_key?.trim() || res?.image_key?.trim();
      if (imageKey) {
        resolvedSpinnerKeyByClient.set(client, imageKey);
        return imageKey;
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      inflightSpinnerUploadByClient.delete(client);
    }
  })();

  inflightSpinnerUploadByClient.set(client, uploadPromise);
  return uploadPromise;
}

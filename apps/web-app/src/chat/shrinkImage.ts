import { MODEL_IMAGE_MAX_BYTES } from './attachmentLimits';

/** Longest side, in pixels, the first attempt is scaled to. Models resize larger images anyway. */
const FIRST_MAX_SIDE = 2048;
/** Smallest longest side worth trying; below it the image is left as it is. */
const MIN_SIDE = 512;
/** Each further attempt is this much smaller on both sides. */
const STEP = 0.75;
/** Attempts per image, the first included. */
const MAX_ATTEMPTS = 6;
/** Encoder quality for the lossy types. */
const QUALITY = 0.85;
/** The result must come in under this share of the limit, so a rounding error cannot cross it. */
const HEADROOM = 0.95;
/** Types that keep their type when shrunk. GIF is left out: a canvas would drop its frames. */
const SHRINKABLE = new Set(['image/png', 'image/jpeg', 'image/webp']);

/** A decoded image. */
export interface Decoded {
  width: number;
  height: number;
  /** What the encoder draws from. */
  source: CanvasImageSource;
  /** Frees the pixels. */
  release: () => void;
}

/** What shrinking needs from the browser; a test supplies its own. */
export interface ShrinkEnv {
  decode: (file: File) => Promise<Decoded>;
  /** Draws the image at `width` x `height` and encodes it, or null when the type is unsupported. */
  encode: (
    image: Decoded,
    width: number,
    height: number,
    type: string,
    quality: number,
  ) => Promise<Blob | null>;
}

/**
 * Whether a file is an image this module can shrink.
 * @param file - type and size of the file.
 * @returns true when it is over the model limit and of a type that keeps its type when shrunk.
 */
export function needsShrinking(file: { type: string; size: number }): boolean {
  return SHRINKABLE.has(file.type) && file.size > MODEL_IMAGE_MAX_BYTES;
}

/**
 * The same image at a smaller size, so it can reach the model. The type, the name and any
 * transparency are kept; the pixels are fewer. A file that is small enough, of another type, or
 * that cannot be made small enough is returned as it came.
 * @param file - the file to shrink.
 * @param env - decoding and encoding; omit for the browser's.
 * @returns the shrunk copy, or `file` itself.
 */
export async function shrinkImage(file: File, env = browserEnv()): Promise<File> {
  if (!env || !needsShrinking(file)) return file;
  let image: Decoded;
  try {
    image = await env.decode(file);
  } catch {
    return file;
  }
  try {
    return (await attempts(file, image, env)) ?? file;
  } catch {
    return file;
  } finally {
    image.release();
  }
}

async function attempts(file: File, image: Decoded, env: ShrinkEnv): Promise<File | undefined> {
  const longest = Math.max(image.width, image.height);
  if (!(longest > 0)) return undefined;
  let scale = Math.min(1, FIRST_MAX_SIDE / longest);
  for (let n = 0; n < MAX_ATTEMPTS && longest * scale >= MIN_SIDE; n += 1) {
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const blob = await env.encode(image, width, height, file.type, QUALITY);
    // A browser that cannot encode the type answers with another one: not what was asked for.
    if (!blob || blob.type !== file.type) return undefined;
    if (blob.size <= MODEL_IMAGE_MAX_BYTES * HEADROOM && blob.size < file.size) {
      return new File([blob], file.name, { type: file.type, lastModified: file.lastModified });
    }
    scale *= STEP;
  }
  return undefined;
}

function browserEnv(): ShrinkEnv | undefined {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return undefined;
  return {
    decode: async (file) => {
      const bitmap = await createImageBitmap(file);
      return {
        width: bitmap.width,
        height: bitmap.height,
        source: bitmap,
        release: () => bitmap.close(),
      };
    },
    encode: (image, width, height, type, quality) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) return Promise.resolve(null);
      context.drawImage(image.source, 0, 0, width, height);
      return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
    },
  };
}

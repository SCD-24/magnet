import { MODEL_IMAGE_MAX_BYTES } from './attachmentLimits';

const FIRST_MAX_SIDE = 2048;
const MIN_SIDE = 512;
const STEP = 0.75;
const MAX_ATTEMPTS = 6;
const QUALITY = 0.85;
const HEADROOM = 0.95;
const SHRINKABLE = new Set(['image/png', 'image/jpeg', 'image/webp']);

export interface Decoded {
  width: number;
  height: number;
  source: CanvasImageSource;
  release: () => void;
}

export interface ShrinkEnv {
  decode: (file: File) => Promise<Decoded>;
  encode: (
    image: Decoded,
    width: number,
    height: number,
    type: string,
    quality: number,
  ) => Promise<Blob | null>;
}

export function needsShrinking(file: { type: string; size: number }): boolean {
  return SHRINKABLE.has(file.type) && file.size > MODEL_IMAGE_MAX_BYTES;
}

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

import { ApiError } from '../api';

const KIB = 1024;
const MIB = KIB * KIB;
const MAX_FILE_MIB = 25;
const MODEL_IMAGE_MAX_MIB = 3.9;
const HTTP_BAD_REQUEST = 400;
const HTTP_TOO_LARGE = 413;
const HTTP_TOO_MANY = 429;
const HTTP_INSUFFICIENT_STORAGE = 507;
const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
/** What browsers name an image taken from the clipboard, which says nothing about it. */
const GENERIC_CLIPBOARD_NAME = /^(image\.[a-z0-9]+)?$/i;

/** Largest image, in bytes, the model is sent; a bigger one is shrunk, or does not reach it. */
export const MODEL_IMAGE_MAX_BYTES = MODEL_IMAGE_MAX_MIB * MIB;
/** Most bytes one attached file may hold. */
export const MAX_FILE_BYTES = MAX_FILE_MIB * MIB;
/** Most files one message may carry. */
export const MAX_FILES = 10;
/** Shortest paste, in characters, that may become a file. */
export const PASTE_FILE_MIN_CHARS = 1000;
/** Most UTF-8 bytes one paste of text may hold. */
export const MAX_PASTE_BYTES = MIB;
/** Width of a month, day, hour, minute or second in a pasted-text name. */
const DATE_PART_WIDTH = 2;
/** First suffix of a pasted-text name that is already taken. */
const SECOND_COPY = 2;
/** Media type of a pasted-text file; the server accepts a paste reference with exactly this. */
export const PASTE_MEDIA_TYPE = 'text/plain';
/** Line that states the limits before anything is uploaded. */
export const LIMITS_TEXT = `Agents can read attached files. Up to ${String(MAX_FILES)} files per message, ${String(MAX_FILE_MIB)} MB each. Images over ${String(MODEL_IMAGE_MAX_MIB)} MB are made smaller; a GIF that large will not reach the model.`;

const FAILURE_TEXT: Readonly<Record<number, string>> = {
  [HTTP_BAD_REQUEST]: 'This conversation cannot take that file.',
  [HTTP_TOO_LARGE]: `over the ${String(MAX_FILE_MIB)} MB limit.`,
  [HTTP_TOO_MANY]: 'Too many uploads right now. Wait a minute and try again.',
  [HTTP_INSUFFICIENT_STORAGE]: 'Your storage is full. Delete some shared files and try again.',
};

/** The files of one add that fit, and why the others were refused. */
export interface ScreenedFiles {
  accepted: File[];
  refused: string[];
}

/**
 * Applies the limits before anything is uploaded.
 * @param files - the files being added.
 * @param room - how many more files the message can take.
 * @returns the files to upload and one sentence per refused file.
 */
export function screenFiles(files: readonly File[], room: number): ScreenedFiles {
  const accepted: File[] = [];
  const refused: string[] = [];
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) {
      refused.push(`${file.name}: over the ${String(MAX_FILE_MIB)} MB limit.`);
    } else if (accepted.length >= room) {
      refused.push(`${file.name}: only ${String(MAX_FILES)} files fit in one message.`);
    } else {
      accepted.push(file);
    }
  }
  return { accepted, refused };
}

/**
 * Whether a file may get a thumbnail. `blob:` URLs inherit the app origin and the type is
 * client-supplied, so only inert raster images qualify; SVG and HTML never do.
 * @param mediaType - the file's type.
 */
export function hasPreview(mediaType: string): boolean {
  return Object.hasOwn(IMAGE_EXTENSIONS, mediaType);
}

/**
 * Whether the file is an image too large to reach the model.
 * @param file - type and size of the file.
 */
export function overModelLimit(file: { type: string; size: number }): boolean {
  return hasPreview(file.type) && file.size > MODEL_IMAGE_MAX_BYTES;
}

/**
 * A sentence for a failed upload.
 * @param error - the rejection of the upload.
 * @returns text safe to show.
 */
export function uploadFailureText(error: unknown): string {
  const text = error instanceof ApiError ? FAILURE_TEXT[error.status] : undefined;
  return text ?? 'Upload failed. Try again.';
}

/**
 * Names the images of a paste: a generic clipboard name becomes pasted-image-<timestamp>; a file
 * copied with a real name keeps it.
 * @param files - the clipboard's files.
 * @param now - the timestamp.
 * @returns the files to add.
 */
export function namePasted(files: readonly File[], now: number): File[] {
  return files.map((file, index) => {
    if (!file.type.startsWith('image/') || !GENERIC_CLIPBOARD_NAME.test(file.name)) return file;
    const extension = IMAGE_EXTENSIONS[file.type] ?? 'png';
    const suffix = index === 0 ? '' : `-${String(index)}`;
    const name = `pasted-image-${String(now)}${suffix}.${extension}`;
    return new File([file], name, { type: file.type });
  });
}

/**
 * Name of a pasted-text file, `pasted-text-<yyyyMMdd-HHmmss>.txt` in local time. A name already
 * taken gets -2, -3 and so on.
 * @param now - when the text was pasted.
 * @param taken - names already given out.
 * @returns a name that is not in `taken`.
 */
export function pastedTextName(now: Date, taken: ReadonlySet<string>): string {
  const two = (n: number): string => String(n).padStart(DATE_PART_WIDTH, '0');
  const day = `${String(now.getFullYear())}${two(now.getMonth() + 1)}${two(now.getDate())}`;
  const time = `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  const stem = `pasted-text-${day}-${time}`;
  let name = `${stem}.txt`;
  for (let n = SECOND_COPY; taken.has(name); n += 1) name = `${stem}-${String(n)}.txt`;
  return name;
}

/**
 * Text of a shared file for the index: the kind of a file, its bounded text or the reason there is
 * none, and the check that an object key belongs to the calling user.
 */
import { FILE_INDEX_MAX_BYTES, PDF_INDEX_MAX_BYTES } from '@magnet/api-contract/retrieval';
import { pdfText } from './pdf-text.js';

/** How a file is read: as UTF-8 text, as a PDF, or not at all. */
export type FileKind = 'text' | 'pdf' | 'other';
/** Why a file gives no text. */
export type FileSkip = 'too_large' | 'not_text' | 'unreadable' | 'no_text';
/** The text of a file, or why there is none. */
export type FileText = { text: string } | { skipped: FileSkip };
/** Size caps of one file, in bytes. */
export interface FileTextLimits {
  maxTextBytes: number;
  maxPdfBytes: number;
}
/** The caps the files source uses. */
export const DEFAULT_FILE_TEXT_LIMITS: FileTextLimits = {
  maxTextBytes: FILE_INDEX_MAX_BYTES,
  maxPdfBytes: PDF_INDEX_MAX_BYTES,
};

/** Bytes of the head that decide whether a file is text (8 KiB). */
export const TEXT_SNIFF_BYTES = 8192;
const PDF_MEDIA_TYPE = 'application/pdf';
const PDF_SUFFIX = '.pdf';
const PDF_MAGIC = [...new TextEncoder().encode('%PDF-')];
const NUL = 0;
const ULID = '[0-7][0-9A-HJKMNP-TV-Z]{25}';
const SHA256_HEX = '[0-9a-f]{64}';
const DOT_SEGMENTS = new Set(['', '.', '..']);

/** Whether `head` starts with the PDF magic `%PDF-`. */
function hasPdfMagic(head: Uint8Array): boolean {
  return PDF_MAGIC.every((byte, i) => head[i] === byte);
}

/** Whether `bytes` decode as UTF-8; `partial` allows a sequence cut at the end. */
function isUtf8(bytes: Uint8Array, partial: boolean): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: partial });
    return true;
  } catch {
    return false;
  }
}

/**
 * The kind of a file: a PDF by media type, `.pdf` name or the `%PDF-` magic; text when its first
 * 8 KiB hold no NUL byte and decode as UTF-8; anything else is `other`.
 * @param contentType - the stored media type.
 * @param path - the file's path in the shared folder.
 * @param head - the first bytes of the file (all of it when shorter than 8 KiB).
 * @returns the kind.
 */
export function kindOf(contentType: string, path: string, head: Uint8Array): FileKind {
  const mediaType = contentType.split(';')[0]?.trim().toLowerCase();
  if (mediaType === PDF_MEDIA_TYPE || path.toLowerCase().endsWith(PDF_SUFFIX)) return 'pdf';
  if (hasPdfMagic(head)) return 'pdf';
  const sniff = head.subarray(0, TEXT_SNIFF_BYTES);
  if (sniff.includes(NUL)) return 'other';
  return isUtf8(sniff, head.length >= TEXT_SNIFF_BYTES) ? 'text' : 'other';
}

/** The text of a UTF-8 file, or why there is none. */
function plainText(bytes: Uint8Array): FileText {
  if (bytes.includes(NUL)) return { skipped: 'not_text' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { skipped: 'not_text' };
  }
  return text.trim() === '' ? { skipped: 'no_text' } : { text };
}

/**
 * The text of a file within the size caps. A PDF is parsed in a child process (see pdfText).
 * @param bytes - the whole file.
 * @param kind - what kindOf returned for it.
 * @param limits - the byte caps of a text file and of a PDF.
 * @returns the text, or why there is none. Never rejects.
 */
export async function fileText(
  bytes: Uint8Array,
  kind: FileKind,
  limits: FileTextLimits = DEFAULT_FILE_TEXT_LIMITS,
): Promise<FileText> {
  if (kind === 'other') return { skipped: 'not_text' };
  if (kind === 'text') {
    return bytes.length > limits.maxTextBytes ? { skipped: 'too_large' } : plainText(bytes);
  }
  if (bytes.length > limits.maxPdfBytes) return { skipped: 'too_large' };
  const out = await pdfText(bytes);
  if (typeof out === 'string') return { skipped: 'unreadable' };
  return out.text.trim() === '' ? { skipped: 'no_text' } : { text: out.text };
}

/** `value` as a literal inside a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether `objectKey` is one of the three keys the writers produce for `userId`:
 * `<userId>/<ulid>`, `shared/<userId>/<ulid>` and `shared/<userId>/<agent ulid>/<64 hex>`. Whole
 * keys are matched, so a dot segment, an empty segment or an extra segment is refused.
 * @param userId - the calling user.
 * @param objectKey - the key about to be read.
 * @returns true only when the key is the user's.
 */
export function ownsKey(userId: string, objectKey: string): boolean {
  if (DOT_SEGMENTS.has(userId) || userId.includes('/')) return false;
  const user = escapeRegExp(userId);
  const shapes = [
    `^${user}/${ULID}$`,
    `^shared/${user}/${ULID}$`,
    `^shared/${user}/${ULID}/${SHA256_HEX}$`,
  ];
  return shapes.some((shape) => new RegExp(shape).test(objectKey));
}

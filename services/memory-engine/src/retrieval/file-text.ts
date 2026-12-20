import { FILE_INDEX_MAX_BYTES, PDF_INDEX_MAX_BYTES } from '@magnet/api-contract/retrieval';
import { pdfText } from './pdf-text.js';

export type FileKind = 'text' | 'pdf' | 'other';
export type FileSkip = 'too_large' | 'not_text' | 'unreadable' | 'no_text';
export type FileText = { text: string } | { skipped: FileSkip };
export interface FileTextLimits {
  maxTextBytes: number;
  maxPdfBytes: number;
}
export const DEFAULT_FILE_TEXT_LIMITS: FileTextLimits = {
  maxTextBytes: FILE_INDEX_MAX_BYTES,
  maxPdfBytes: PDF_INDEX_MAX_BYTES,
};

export const TEXT_SNIFF_BYTES = 8192;
const PDF_MEDIA_TYPE = 'application/pdf';
const PDF_SUFFIX = '.pdf';
const PDF_MAGIC = [...new TextEncoder().encode('%PDF-')];
const NUL = 0;
const ULID = '[0-7][0-9A-HJKMNP-TV-Z]{25}';
const SHA256_HEX = '[0-9a-f]{64}';
const DOT_SEGMENTS = new Set(['', '.', '..']);

function hasPdfMagic(head: Uint8Array): boolean {
  return PDF_MAGIC.every((byte, i) => head[i] === byte);
}

function isUtf8(bytes: Uint8Array, partial: boolean): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: partial });
    return true;
  } catch {
    return false;
  }
}

export function kindOf(contentType: string, path: string, head: Uint8Array): FileKind {
  const mediaType = contentType.split(';')[0]?.trim().toLowerCase();
  if (mediaType === PDF_MEDIA_TYPE || path.toLowerCase().endsWith(PDF_SUFFIX)) return 'pdf';
  if (hasPdfMagic(head)) return 'pdf';
  const sniff = head.subarray(0, TEXT_SNIFF_BYTES);
  if (sniff.includes(NUL)) return 'other';
  return isUtf8(sniff, head.length >= TEXT_SNIFF_BYTES) ? 'text' : 'other';
}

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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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

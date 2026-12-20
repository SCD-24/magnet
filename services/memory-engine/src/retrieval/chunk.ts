import { createHash } from 'node:crypto';
import {
  CHUNK_MAX_CHARS,
  CHUNK_OVERLAP_CHARS,
  CHUNK_TARGET_CHARS,
  MAX_CHUNKS_PER_SOURCE,
} from '@magnet/api-contract/retrieval';

export const CHUNKER_VERSION = 1;

const MIN_FILL_RATIO = 0.5;
const MIN_FILL_CHARS = Math.floor(CHUNK_TARGET_CHARS * MIN_FILL_RATIO);

// eslint-disable-next-line no-control-regex -- matching control characters is this pattern's job
const C0_CONTROLS = /[\u0000-\u0008\u000B-\u001F]/g;
const BLANK_LINE_RUNS = /\n(?:[ \t]*\n){2,}/g;
const PARAGRAPH_BREAK = /\n[ \t]*\n\s*/g;
const SENTENCE_END = /[.!?…]["')\]”’]*\s+/g;
const WHITESPACE = /\s+/g;
const HIGH_SURROGATE = /[\uD800-\uDBFF]/;
const LOW_SURROGATE = /[\uDC00-\uDFFF]/;

export interface ChunkResult {
  chunks: string[];
  truncated: boolean;
}

export function normalise(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\r\n/g, '\n')
    .replace(C0_CONTROLS, '')
    .replace(BLANK_LINE_RUNS, '\n\n');
}

export function safeCut(text: string, at: number): number {
  if (at <= 0 || at >= text.length) return at;
  const splits = LOW_SURROGATE.test(text[at]!) && HIGH_SURROGATE.test(text[at - 1]!);
  return splits ? at - 1 : at;
}

function lastBreak(text: string, lo: number, hi: number, re: RegExp): number {
  let end = -1;
  for (const m of text.slice(lo, hi).matchAll(re)) end = lo + m.index + m[0].length;
  return end;
}

function chunkEnd(text: string, start: number): number {
  const hi = start + CHUNK_TARGET_CHARS;
  if (text.length <= hi) return text.length;
  const lo = start + MIN_FILL_CHARS;
  for (const re of [PARAGRAPH_BREAK, SENTENCE_END, WHITESPACE]) {
    const end = lastBreak(text, lo, hi, re);
    if (end > lo) return end;
  }
  const forward = text.slice(hi, start + CHUNK_MAX_CHARS).search(/\s/);
  return forward >= 0 ? hi + forward : safeCut(text, hi);
}

function nextStart(text: string, end: number): number {
  const from = safeCut(text, end - CHUNK_OVERLAP_CHARS);
  if (/\s/.test(text[from - 1] ?? '')) return from;
  const tail = text.slice(from, end).trimEnd();
  const gap = /\s+/.exec(tail);
  return gap ? from + gap.index + gap[0].length : from;
}

export function chunk(text: string): ChunkResult {
  const body = normalise(text).trim();
  const chunks: string[] = [];
  let start = 0;
  while (start < body.length && chunks.length < MAX_CHUNKS_PER_SOURCE) {
    const end = chunkEnd(body, start);
    const piece = body.slice(start, end).trim();
    if (piece !== '') chunks.push(piece);
    if (end >= body.length) return { chunks, truncated: false };
    start = nextStart(body, end);
  }
  return { chunks, truncated: body.slice(start).trim() !== '' };
}

export function sourceVersion(parts: string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(`${Buffer.byteLength(part, 'utf8')}:`);
    hash.update(part, 'utf8');
  }
  return hash.digest('hex');
}

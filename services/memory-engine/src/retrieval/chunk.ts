/**
 * Chunking: normalises a source text and splits it into bounded, overlapping chunks for the
 * index. Pure: no database, no clock.
 */
import { createHash } from 'node:crypto';
import {
  CHUNK_MAX_CHARS,
  CHUNK_OVERLAP_CHARS,
  CHUNK_TARGET_CHARS,
  MAX_CHUNKS_PER_SOURCE,
} from '@magnet/api-contract/retrieval';

/** Version of the chunking rules; callers include it in the parts given to {@link sourceVersion}. */
export const CHUNKER_VERSION = 1;

/** Shortest share of the target a chunk fills before a paragraph or sentence break may end it. */
const MIN_FILL_RATIO = 0.5;
const MIN_FILL_CHARS = Math.floor(CHUNK_TARGET_CHARS * MIN_FILL_RATIO);

/** C0 controls other than tab and newline. */
// eslint-disable-next-line no-control-regex -- matching control characters is this pattern's job
const C0_CONTROLS = /[\u0000-\u0008\u000B-\u001F]/g;
/** Three or more line ends with only spaces or tabs between them. */
const BLANK_LINE_RUNS = /\n(?:[ \t]*\n){2,}/g;
const PARAGRAPH_BREAK = /\n[ \t]*\n\s*/g;
const SENTENCE_END = /[.!?…]["')\]”’]*\s+/g;
const WHITESPACE = /\s+/g;
const HIGH_SURROGATE = /[\uD800-\uDBFF]/;
const LOW_SURROGATE = /[\uDC00-\uDFFF]/;

/** Result of {@link chunk}. */
export interface ChunkResult {
  chunks: string[];
  /** True when text beyond {@link MAX_CHUNKS_PER_SOURCE} chunks was dropped. */
  truncated: boolean;
}

/**
 * Normalises text for indexing: NFC, CR LF to LF, C0 controls other than tab and newline
 * removed, runs of blank lines collapsed to one blank line.
 * @param text - the raw text.
 * @returns the normalised text.
 */
export function normalise(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\r\n/g, '\n')
    .replace(C0_CONTROLS, '')
    .replace(BLANK_LINE_RUNS, '\n\n');
}

/**
 * Moves a cut position back by one when it would fall inside a surrogate pair.
 * @param text - the text being cut.
 * @param at - the proposed cut position (UTF-16 index).
 * @returns a position that never splits a surrogate pair.
 */
export function safeCut(text: string, at: number): number {
  if (at <= 0 || at >= text.length) return at;
  const splits = LOW_SURROGATE.test(text[at]!) && HIGH_SURROGATE.test(text[at - 1]!);
  return splits ? at - 1 : at;
}

/** End of the last match of `re` inside text[lo, hi), or -1. */
function lastBreak(text: string, lo: number, hi: number, re: RegExp): number {
  let end = -1;
  for (const m of text.slice(lo, hi).matchAll(re)) end = lo + m.index + m[0].length;
  return end;
}

/** Where the chunk that starts at `start` ends: paragraph, sentence, whitespace, else a hard cut. */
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

/** Start of the next chunk: about CHUNK_OVERLAP_CHARS before `end`, on a word start when one exists. */
function nextStart(text: string, end: number): number {
  const from = safeCut(text, end - CHUNK_OVERLAP_CHARS);
  if (/\s/.test(text[from - 1] ?? '')) return from;
  const tail = text.slice(from, end).trimEnd();
  const gap = /\s+/.exec(tail);
  return gap ? from + gap.index + gap[0].length : from;
}

/**
 * Splits text into chunks of at most CHUNK_MAX_CHARS that aim at CHUNK_TARGET_CHARS, breaking on
 * paragraphs, then sentence ends, then whitespace, never inside a surrogate pair. Neighbours
 * overlap by about CHUNK_OVERLAP_CHARS. The same input always gives the same chunks.
 * @param text - the raw text; it is normalised first.
 * @returns the chunks, and whether text beyond MAX_CHUNKS_PER_SOURCE chunks was dropped.
 */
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

/**
 * SHA-256 hex of the parts. Each part is length-prefixed, so ['ab', 'c'] and ['a', 'bc'] differ.
 * @param parts - the values that identify a source's content, including {@link CHUNKER_VERSION}.
 * @returns the lowercase hex digest.
 */
export function sourceVersion(parts: string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(`${Buffer.byteLength(part, 'utf8')}:`);
    hash.update(part, 'utf8');
  }
  return hash.digest('hex');
}

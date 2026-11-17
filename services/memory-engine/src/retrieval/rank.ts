/**
 * Ranking: reciprocal rank fusion of the keyword and vector legs, the keyword leg's terms, and
 * result snippets. Pure: no database, no clock.
 */
import { FUSION_K, SNIPPET_MAX_CHARS } from '@magnet/api-contract/retrieval';
import { safeCut } from './chunk.js';

/** Most terms the keyword leg is given. */
export const OR_TERMS_MAX = 24;
/** Shortest term, in code points. */
const MIN_TERM_LENGTH = 2;
/** Share of the snippet window placed before the matching term. */
const SNIPPET_LEAD_RATIO = 0.5;

/** One row of a ranking leg, best first. `at` is an ISO-8601 timestamp. */
export interface Ranked {
  id: string;
  at: string;
}

/** A row after fusion, with its fused score. */
export type Fused<T extends Ranked> = T & { score: number };

/** Milliseconds of an ISO timestamp; an unparseable one sorts as the oldest. */
function timeOf(at: string): number {
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? -Infinity : ms;
}

/** Higher score first, then the newer `at`, then the lower id. */
function compareFused(a: Fused<Ranked>, b: Fused<Ranked>): number {
  if (a.score !== b.score) return b.score - a.score;
  const ta = timeOf(a.at);
  const tb = timeOf(b.at);
  if (ta !== tb) return tb > ta ? 1 : -1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/** Adds one leg's reciprocal-rank scores; a repeated id in a leg counts at its best rank only. */
function addLeg<T extends Ranked>(into: Map<string, Fused<T>>, leg: T[], k: number): void {
  const seen = new Set<string>();
  leg.forEach((row, index) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    const gain = 1 / (k + index + 1);
    const prior = into.get(row.id);
    if (prior) prior.score += gain;
    else into.set(row.id, { ...row, score: gain });
  });
}

/**
 * Reciprocal rank fusion: each row scores the sum over the legs of 1 / (k + rank), rank from 1.
 * Ties go to the newer `at`, then the lower id, so the order is total and repeatable.
 * @param keyword - the keyword leg, best first.
 * @param vector - the vector leg, best first.
 * @param k - the rank constant.
 * @returns the fused rows, best first; a row in both legs keeps its keyword-leg fields.
 */
export function fuse<T extends Ranked>(keyword: T[], vector: T[], k = FUSION_K): Fused<T>[] {
  const scores = new Map<string, Fused<T>>();
  addLeg(scores, keyword, k);
  addLeg(scores, vector, k);
  return [...scores.values()].sort(compareFused);
}

/**
 * The distinct words of a query for the keyword leg: runs of letters (with their combining
 * marks) and digits, at least two code points long, lowercased, in order of first appearance.
 * @param query - the search query.
 * @param max - most terms returned.
 * @returns at most `max` terms.
 */
export function orTerms(query: string, max = OR_TERMS_MAX): string[] {
  const terms = new Set<string>();
  for (const m of query.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    if (terms.size >= max) break;
    const word = m[0].toLowerCase();
    if ([...word].length >= MIN_TERM_LENGTH) terms.add(word);
  }
  return [...terms];
}

/** Escapes a term for use inside a regular expression. */
function escapeTerm(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Index and length of the earliest case-insensitive match of any term, or of nothing at 0. */
function firstHit(content: string, terms: string[]): { at: number; length: number } {
  const usable = terms.filter((t) => t !== '');
  if (usable.length === 0) return { at: 0, length: 0 };
  const m = new RegExp(usable.map(escapeTerm).join('|'), 'iu').exec(content);
  return m ? { at: m.index, length: m[0].length } : { at: 0, length: 0 };
}

/** Moves a window start forward past the first word break before the hit, if it cuts a word. */
function startOnWord(content: string, start: number, hitAt: number): number {
  if (start === 0 || /\s/.test(content[start - 1]!)) return start;
  const gap = /\s+/.exec(content.slice(start, hitAt));
  return gap ? start + gap.index + gap[0].length : start;
}

/** Moves a window end back to the last word break after the hit, if it cuts a word. */
function endOnWord(content: string, end: number, hitEnd: number): number {
  if (end >= content.length || /\s/.test(content[end]!)) return end;
  const lo = Math.min(hitEnd, end);
  const breaks = [...content.slice(lo, end).matchAll(/\s/g)];
  const last = breaks.at(-1);
  return last ? lo + last.index : safeCut(content, end);
}

/**
 * The window of a chunk around the first matching term, cut on word boundaries.
 * @param content - the chunk text.
 * @param terms - the query terms; the earliest match of any of them anchors the window.
 * @param max - longest snippet, in UTF-16 code units.
 * @returns at most `max` characters; the start of the chunk when no term matches.
 */
export function snippet(content: string, terms: string[], max = SNIPPET_MAX_CHARS): string {
  if (content.length <= max) return content.trim();
  const hit = firstHit(content, terms);
  const lead = Math.floor((max - Math.min(hit.length, max)) * SNIPPET_LEAD_RATIO);
  const raw = Math.max(0, Math.min(hit.at - lead, content.length - max));
  const start = startOnWord(content, safeCut(content, raw), hit.at);
  const end = endOnWord(content, start + max, hit.at + hit.length);
  return content.slice(start, end).trim();
}

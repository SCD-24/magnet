import { FUSION_K, SNIPPET_MAX_CHARS } from '@magnet/api-contract/retrieval';
import { safeCut } from './chunk.js';

export const OR_TERMS_MAX = 24;
const MIN_TERM_LENGTH = 2;
const SNIPPET_LEAD_RATIO = 0.5;

export interface Ranked {
  id: string;
  at: string;
}

export type Fused<T extends Ranked> = T & { score: number };

function timeOf(at: string): number {
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? -Infinity : ms;
}

function compareFused(a: Fused<Ranked>, b: Fused<Ranked>): number {
  if (a.score !== b.score) return b.score - a.score;
  const ta = timeOf(a.at);
  const tb = timeOf(b.at);
  if (ta !== tb) return tb > ta ? 1 : -1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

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

export function fuse<T extends Ranked>(keyword: T[], vector: T[], k = FUSION_K): Fused<T>[] {
  const scores = new Map<string, Fused<T>>();
  addLeg(scores, keyword, k);
  addLeg(scores, vector, k);
  return [...scores.values()].sort(compareFused);
}

export function orTerms(query: string, max = OR_TERMS_MAX): string[] {
  const terms = new Set<string>();
  for (const m of query.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    if (terms.size >= max) break;
    const word = m[0].toLowerCase();
    if ([...word].length >= MIN_TERM_LENGTH) terms.add(word);
  }
  return [...terms];
}

function escapeTerm(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function firstHit(content: string, terms: string[]): { at: number; length: number } {
  const usable = terms.filter((t) => t !== '');
  if (usable.length === 0) return { at: 0, length: 0 };
  const m = new RegExp(usable.map(escapeTerm).join('|'), 'iu').exec(content);
  return m ? { at: m.index, length: m[0].length } : { at: 0, length: 0 };
}

function startOnWord(content: string, start: number, hitAt: number): number {
  if (start === 0 || /\s/.test(content[start - 1]!)) return start;
  const gap = /\s+/.exec(content.slice(start, hitAt));
  return gap ? start + gap.index + gap[0].length : start;
}

function endOnWord(content: string, end: number, hitEnd: number): number {
  if (end >= content.length || /\s/.test(content[end]!)) return end;
  const lo = Math.min(hitEnd, end);
  const breaks = [...content.slice(lo, end).matchAll(/\s/g)];
  const last = breaks.at(-1);
  return last ? lo + last.index : safeCut(content, end);
}

export function snippet(content: string, terms: string[], max = SNIPPET_MAX_CHARS): string {
  if (content.length <= max) return content.trim();
  const hit = firstHit(content, terms);
  const lead = Math.floor((max - Math.min(hit.length, max)) * SNIPPET_LEAD_RATIO);
  const raw = Math.max(0, Math.min(hit.at - lead, content.length - max));
  const start = startOnWord(content, safeCut(content, raw), hit.at);
  const end = endOnWord(content, start + max, hit.at + hit.length);
  return content.slice(start, end).trim();
}
